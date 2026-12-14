import type { AudioTrackClip, MediaAsset, Project } from '../../../types/editor';
import { analyzeProjectVideoSpeechEnvelope, computeDuckingGainEnvelope, evaluateAudioClipGainAtTime } from '../../audio/audioDucking';
import { buildSilentAacFrame, extractAudioRangeAsAdts, extractAudioRangeAsMp4, extractRawAudioPacketsInRange, parseMp4AudioTrackFromBlob, type Mp4AudioTrackInfo } from '../../audio/mp4AudioExtractor';
import { buildVarispeedAudioBuffer } from '../../audio/varispeedResampler';
import { getAudioClipDuration, getClipDuration, getOverlayClipDuration } from '../../math/timelineOps';
import { throwIfExportAborted, waitForExportDelay, waitForExportOperation } from './exportAbort';
import { normalizeAacPacket } from './aacPacket';

async function selectSupportedAudioConfig(): Promise<{
  muxerCodec: 'aac';
  encoderConfig: AudioEncoderConfig;
} | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;

  // Strictly request AAC-LC (`mp4a.40.2`, raw 'aac' format — NEVER Opus inside MP4 because
  // Apple iOS Photos / QuickTime / AVPlayer plays Opus-in-MP4 completely silent!).
  // When unavailable, unchanged compatible AAC may be copied; edited audio uses a mixed recording.
  const candidates: (AudioEncoderConfig & { aac?: { format: 'aac' | 'adts' } })[] = [
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000, aac: { format: 'aac' } },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 },
    { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128_000 },
    { codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 2, bitrate: 128_000 },
  ];

  for (const cfg of candidates) {
    try {
      const res = await AudioEncoder.isConfigSupported(cfg);
      if (res.supported) {
        return { muxerCodec: 'aac', encoderConfig: res.config || cfg };
      }
    } catch {
      // try next
    }
  }
  return null;
}

const MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES = 60 * 1024 * 1024;

function isAudioTrackAudible(clip: AudioTrackClip): boolean {
  return !clip.muted && (clip.volume > 0.001 || clip.volumeKeyframes?.some((key) => key.volume > 0.001));
}

export function projectHasAudio(project: Project, mediaMap: Record<string, MediaAsset>): boolean {
  if (project.globalMuted) return false;
  return project.clips.some((c) => !c.muted && !c.isFreezeFrame && c.volume > 0.001 && mediaMap[c.mediaId]?.kind !== 'image')
    || (project.audioClips || []).some(isAudioTrackAudible)
    || (project.overlayClips || []).some((c) => c.kind === 'video' && !c.muted && c.volume > 0.001);
}

export async function renderMixedAudioBuffer(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  totalDuration: number,
  signal?: AbortSignal,
  sampleRate = 48000,
): Promise<AudioBuffer | null> {
  throwIfExportAborted(signal);
  if (!projectHasAudio(project, mediaMap)) return null;

  const totalSamples = Math.max(1, Math.ceil(totalDuration * sampleRate));
  const OfflineCtx =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;
  if (!OfflineCtx) throw new Error('Este navegador não oferece mixagem de áudio para exportar este projeto.');

  const offlineCtx = new OfflineCtx(2, totalSamples, sampleRate);
  const decodedCache = new Map<string, AudioBuffer | null>();
  const mp4TrackCache = new Map<string, Mp4AudioTrackInfo | null>();

  const decodeSmallAsset = async (asset: MediaAsset): Promise<AudioBuffer | null> => {
    let decoded = decodedCache.get(asset.id);
    if (decoded === undefined) {
      if (asset.sizeBytes > MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES) {
        decoded = null;
      } else {
        try {
          const arrBuf = await waitForExportOperation(asset.blob.arrayBuffer(), signal);
          decoded = await waitForExportOperation(offlineCtx.decodeAudioData(arrBuf), signal);
        } catch {
          throwIfExportAborted(signal);
          decoded = null;
        }
      }
      decodedCache.set(asset.id, decoded);
    }
    return decoded;
  };

  /**
   * Decodes ONLY the `[trimStart, trimEnd]` audio window for huge (>60 MB, multi-GB 4K60 iPhone .MOV/.MP4)
   * videos via zero-RAM `blob.slice()` MP4/MOV demuxing so iOS Safari NEVER hits a Jetsam OOM crash!
   */
  const decodeClipAudioRangeSafe = async (
    asset: MediaAsset,
    trimStart: number,
    trimEnd: number,
  ): Promise<{ buffer: AudioBuffer; bufferOffsetSec: number } | null> => {
    if (asset.sizeBytes <= MAX_DIRECT_AUDIO_ARRAYBUFFER_BYTES) {
      const full = await decodeSmallAsset(asset);
      if (full) return { buffer: full, bufferOffsetSec: 0 };
    }

    let track = mp4TrackCache.get(asset.id);
    if (track === undefined) {
      track = await waitForExportOperation(parseMp4AudioTrackFromBlob(asset.blob), signal);
      mp4TrackCache.set(asset.id, track);
    }
    if (!track) {
      if (asset.kind === 'audio') throw new Error(`O formato de áudio de "${asset.name}" não pôde ser decodificado.`);
      return null;
    }

    const checkRange = (buffer: AudioBuffer, bufferOffsetSec: number) => {
      if (bufferOffsetSec + buffer.duration < Math.min(trimEnd, track.durationSec) - 0.15) {
        throw new Error(`O trecho de áudio de "${asset.name}" excede o tamanho que este navegador conseguiu decodificar.`);
      }
      return { buffer, bufferOffsetSec };
    };
    try {
      const extracted = await extractAudioRangeAsAdts(asset.blob, track, trimStart, trimEnd);
      if (extracted) {
        try {
          const decoded = await waitForExportOperation(offlineCtx.decodeAudioData(extracted.adtsBuffer), signal);
          return checkRange(decoded, extracted.actualStartSec);
        } catch {
          throwIfExportAborted(signal);
          const mp4 = await extractAudioRangeAsMp4(asset.blob, track, trimStart, trimEnd);
          if (mp4) {
            const decoded = await waitForExportOperation(offlineCtx.decodeAudioData(mp4.mp4Buffer), signal);
            return checkRange(decoded, mp4.actualStartSec);
          }
        }
      }
      throw new Error('A faixa de áudio existe, mas não pôde ser extraída.');
    } catch (err) {
      throwIfExportAborted(signal);
      throw new Error(`Não foi possível decodificar o áudio de "${asset.name}".`, { cause: err });
    }
  };

  let scheduledAny = false;
  const scheduledSources: AudioBufferSourceNode[] = [];
  const gainNodes: GainNode[] = [];
  try {

  // 1. Video clip audio tracks with true CapCut varispeed pitch shift (constant speed, speed ramp pitch curve, and reverse!)
  for (const clip of project.clips) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001) continue;
    const asset = mediaMap[clip.mediaId];
    if (!asset || asset.kind === 'image') continue;
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, clip.trimStart, clip.trimEnd);
    if (!rangeDecoded) continue;

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, clip.trimStart - rangeDecoded.bufferOffsetSec);
    const relTrimEnd = Math.min(
      decoded.duration,
      clip.trimEnd - rangeDecoded.bufferOffsetSec,
    );
    if (relTrimEnd <= relTrimStart) continue;

    const src = offlineCtx.createBufferSource();
    scheduledSources.push(src);
    const clipDur = getClipDuration(clip);

    const needsVarispeedResample =
      clip.reversed ||
      Boolean(clip.speedRamp?.enabled) ||
      Math.abs((clip.speed || 1) - 1) > 0.001;

    const gainNode = offlineCtx.createGain();
    gainNodes.push(gainNode);
    const baseGain = Math.max(0, Math.min(2, clip.volume));
    gainNode.gain.setValueAtTime(baseGain, clip.timelineStart);

    if (clip.animation.inType === 'fade' && clip.animation.inDuration > 0.02) {
      const fadeInEnd = clip.timelineStart + Math.min(clipDur, clip.animation.inDuration);
      gainNode.gain.setValueAtTime(0.0001, clip.timelineStart);
      gainNode.gain.linearRampToValueAtTime(baseGain, fadeInEnd);
    }
    if (clip.animation.outType === 'fade' && clip.animation.outDuration > 0.02) {
      const fadeOutStart = Math.max(
        clip.timelineStart,
        clip.timelineStart + clipDur - Math.min(clipDur, clip.animation.outDuration),
      );
      gainNode.gain.setValueAtTime(baseGain, fadeOutStart);
      gainNode.gain.linearRampToValueAtTime(0.0001, clip.timelineStart + clipDur);
    }

    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);

    if (needsVarispeedResample) {
      // Sample-accurate cubic varispeed buffer: exact pitch curve on speed ramps, slow=grave, fast=agudo, + reverse!
      const resampled = buildVarispeedAudioBuffer(
        offlineCtx,
        decoded,
        relTrimStart,
        relTrimEnd,
        clip.speed || 1,
        clip.speedRamp,
        clip.reversed,
      );
      src.buffer = resampled;
      src.playbackRate.value = 1.0;
      src.start(clip.timelineStart, 0, resampled.duration);
    } else {
      src.buffer = decoded;
      src.playbackRate.value = 1.0;
      src.start(clip.timelineStart, relTrimStart, relTrimEnd - relTrimStart);
    }
    scheduledAny = true;
  }

  // 2. External Audio Tracks with Auto-Ducking & Volume Keyframes!
  const anyDucking = (project.audioClips || []).some((a) => a.ducking?.enabled);
  const speechEnv = anyDucking
    ? await analyzeProjectVideoSpeechEnvelope(project, mediaMap)
    : null;

  for (const aClip of project.audioClips || []) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (!isAudioTrackAudible(aClip)) continue;
    const asset = mediaMap[aClip.mediaId];
    if (!asset || asset.blob.size === 0) {
      throw new Error(`Reconecte o arquivo de áudio "${aClip.name}" antes de exportar.`);
    }
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, aClip.trimStart, aClip.trimEnd);
    if (!rangeDecoded) throw new Error(`Não foi possível decodificar o áudio de "${aClip.name}".`);

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, aClip.trimStart - rangeDecoded.bufferOffsetSec);
    const src = offlineCtx.createBufferSource();
    scheduledSources.push(src);
    src.buffer = decoded;

    const gainNode = offlineCtx.createGain();
    gainNodes.push(gainNode);
    const dur = Math.min(getAudioClipDuration(aClip), Math.max(0, decoded.duration - relTrimStart));
    if (dur <= 0 || dur < Math.min(getAudioClipDuration(aClip), totalDuration - aClip.timelineStart) - 0.15) {
      throw new Error(`O navegador não decodificou todo o trecho de áudio de "${aClip.name}".`);
    }
    const duckEnv = aClip.ducking?.enabled
      ? computeDuckingGainEnvelope(
          speechEnv,
          aClip.ducking.reductionPct,
          aClip.ducking.threshold,
          aClip.ducking.attackSec,
          aClip.ducking.releaseSec,
        )
      : null;

    // Schedule gain curve at 20Hz resolution (handles fades + volume keyframes + auto-ducking smoothly!)
    const stepSec = 0.05;
    const steps = Math.max(2, Math.ceil(dur / stepSec));
    for (let s = 0; s <= steps; s++) {
      const local = Math.min(dur, s * stepSec);
      const tGlobal = aClip.timelineStart + local;
      const g = Math.max(0.0001, evaluateAudioClipGainAtTime(aClip, tGlobal, duckEnv, 20));
      if (s === 0) gainNode.gain.setValueAtTime(g, tGlobal);
      else gainNode.gain.linearRampToValueAtTime(g, tGlobal);
    }

    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);
    src.start(aClip.timelineStart, relTrimStart, dur);
    scheduledAny = true;
  }

  // 3. Video Overlay (PiP / Multi-Layer Video) audio tracks!
  for (const ov of project.overlayClips || []) {
    if (signal?.aborted) {
      throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
    }
    if (ov.kind !== 'video' || ov.muted || ov.volume <= 0.001) continue;
    const asset = mediaMap[ov.mediaId];
    if (!asset || asset.kind === 'image') continue;
    const rangeDecoded = await decodeClipAudioRangeSafe(asset, ov.trimStart, ov.trimEnd);
    if (!rangeDecoded) continue;

    const decoded = rangeDecoded.buffer;
    const relTrimStart = Math.max(0, ov.trimStart - rangeDecoded.bufferOffsetSec);
    const dur = Math.min(getOverlayClipDuration(ov), Math.max(0, decoded.duration - relTrimStart));
    if (dur <= 0) continue;

    const src = offlineCtx.createBufferSource();
    scheduledSources.push(src);
    src.buffer = decoded;
    const gainNode = offlineCtx.createGain();
    gainNodes.push(gainNode);
    gainNode.gain.setValueAtTime(Math.max(0, Math.min(2, ov.volume)), ov.timelineStart);
    src.connect(gainNode);
    gainNode.connect(offlineCtx.destination);
    src.start(ov.timelineStart, relTrimStart, dur);
    scheduledAny = true;
  }

  decodedCache.clear();
  mp4TrackCache.clear();
  if (!scheduledAny) return null;
  return await waitForExportOperation(offlineCtx.startRendering(), signal, 120_000, 'O navegador não concluiu a mixagem de áudio.');
  } finally {
    for (const source of scheduledSources) {
      try { source.stop(); } catch { /* source may not have started */ }
      source.disconnect();
      source.buffer = null;
    }
    for (const gain of gainNodes) gain.disconnect();
    decodedCache.clear();
    mp4TrackCache.clear();
  }
}

export interface EncodedAudioPacket {
  data: Uint8Array;
  type: 'key' | 'delta';
  timestamp: number;
  duration: number;
  description?: Uint8Array;
}

export interface PreparedAudioTrack {
  muxerCodec: 'aac' | 'opus';
  codecString: string;
  sampleRate: number;
  numberOfChannels: number;
  packets: EncodedAudioPacket[];
  usedPassThrough: boolean;
}

interface PassThroughSpan {
  mediaId: string;
  timelineStart: number;
  durationSec: number;
  trimStart: number;
  trimEnd: number;
  canRemux: boolean;
}

/** A packet copy is valid only when it reproduces every audible layer unchanged. */
export function getPassThroughSpans(project: Project): PassThroughSpan[] | null {
  if (project.globalMuted) return [];
  const spans: PassThroughSpan[] = [];
  for (const clip of project.clips) {
    if (clip.muted || clip.isFreezeFrame || clip.volume <= 0.001) continue;
    if (Math.abs(clip.volume - 1) > 0.001 || clip.reversed || clip.speedRamp?.enabled
      || Math.abs((clip.speed || 1) - 1) > 0.001
      || (clip.animation.inType === 'fade' && clip.animation.inDuration > 0.02)
      || (clip.animation.outType === 'fade' && clip.animation.outDuration > 0.02)) return null;
    spans.push({ ...clip, durationSec: getClipDuration(clip), canRemux: true });
  }
  for (const clip of project.audioClips || []) {
    if (!isAudioTrackAudible(clip)) continue;
    if (Math.abs(clip.volume - 1) > 0.001 || clip.fadeIn > 0.02 || clip.fadeOut > 0.02
      || clip.ducking?.enabled || clip.volumeKeyframes?.length) return null;
    spans.push({ ...clip, durationSec: getAudioClipDuration(clip), canRemux: true });
  }
  for (const clip of project.overlayClips || []) {
    if (clip.kind !== 'video' || clip.muted || clip.volume <= 0.001) continue;
    if (Math.abs(clip.volume - 1) > 0.001) return null;
    spans.push({ ...clip, durationSec: getOverlayClipDuration(clip), canRemux: true });
  }
  spans.sort((a, b) => a.timelineStart - b.timelineStart);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i].timelineStart < spans[i - 1].timelineStart + spans[i - 1].durationSec - 0.001) return null;
  }
  return spans;
}

/** Copies AAC only when every audible layer can be represented without mixing or processing. */
export async function buildPassThroughAacTimeline(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  totalDuration: number,
  signal?: AbortSignal,
  diagOut?: { reason: string },
): Promise<PreparedAudioTrack | null> {
  throwIfExportAborted(signal);
  if (project.globalMuted || totalDuration <= 0) {
    if (diagOut) diagOut.reason = 'projeto mudo';
    return null;
  }

  const trackCache = new Map<string, Mp4AudioTrackInfo | null>();
  const getTrack = async (asset: MediaAsset | undefined): Promise<Mp4AudioTrackInfo | null> => {
    if (!asset || asset.kind === 'image') return null;
    let cached = trackCache.get(asset.id);
    if (cached === undefined) {
      cached = await parseMp4AudioTrackFromBlob(asset.blob);
      trackCache.set(asset.id, cached);
    }
    return cached;
  };

  const buildFromSpans = async (spans: PassThroughSpan[]): Promise<PreparedAudioTrack | null> => {
    // Pick target AAC format from the first remuxable clip with a valid MP4/MOV AAC track
    let targetTrack: Mp4AudioTrackInfo | null = null;
    for (const span of spans) {
      if (!span.canRemux) continue;
      const tr = await getTrack(mediaMap[span.mediaId]);
      if (tr && tr.samples.length > 0) {
        targetTrack = tr;
        break;
      }
    }
    if (!targetTrack || targetTrack.audioObjectType !== 2 || targetTrack.channelConfig > 2) return null;

    // A different codec configuration, missing track or truncated extraction cannot be replaced by silence.
    for (const span of spans) {
      const track = await getTrack(mediaMap[span.mediaId]);
      if (!track || track.audioObjectType !== 2 || track.channelConfig !== targetTrack.channelConfig
        || track.sampleRate !== targetTrack.sampleRate || track.ascBytes.length !== targetTrack.ascBytes.length
        || !track.ascBytes.every((value, index) => value === targetTrack!.ascBytes[index])) return null;
    }

    const totalDurUs = Math.max(1, Math.round(totalDuration * 1_000_000));
    const silentFrame = buildSilentAacFrame(targetTrack.channelConfig);
    const silentDurUs = Math.max(1, Math.round((1024 / targetTrack.sampleRate) * 1_000_000));
    const packets: EncodedAudioPacket[] = [];
    let cursorUs = 0;
    let lastTsUs = -1;
    let realPacketCount = 0;

    const pushPacket = (data: Uint8Array, durationUs: number) => {
      const ts = lastTsUs >= 0 ? Math.max(lastTsUs + 1, cursorUs) : cursorUs;
      lastTsUs = ts;
      packets.push({
        data,
        type: 'key',
        timestamp: ts,
        duration: Math.max(1, durationUs),
      });
      cursorUs = ts + Math.max(1, durationUs);
    };

    const appendSilenceUntil = (targetEndUs: number) => {
      let guard = 0;
      while (cursorUs + Math.round(silentDurUs * 0.5) < targetEndUs && guard++ < 500_000) {
        pushPacket(silentFrame, silentDurUs);
      }
    };

    const sorted = [...spans].sort((a, b) => a.timelineStart - b.timelineStart);
    for (const span of sorted) {
      if (signal?.aborted) {
        throw new DOMException('Exportação cancelada pelo usuário.', 'AbortError');
      }
      const clipStartUs = Math.max(0, Math.round(span.timelineStart * 1_000_000));
      const clipEndUs = Math.min(
        totalDurUs,
        Math.round((span.timelineStart + span.durationSec) * 1_000_000),
      );
      if (clipEndUs <= clipStartUs) continue;

      if (clipStartUs > cursorUs + Math.round(silentDurUs * 0.5)) {
        appendSilenceUntil(clipStartUs);
      }

      const asset = mediaMap[span.mediaId];
      const track = span.canRemux ? await getTrack(asset) : null;
      const compatible = Boolean(
        asset &&
          track &&
          track.sampleRate === targetTrack.sampleRate &&
          track.channelConfig === targetTrack.channelConfig,
      );

      if (compatible && asset && track) {
        // Drift compensation keeps A/V sync within +/- half an AAC frame (~10.6ms) even across hundreds of cuts!
        const driftSec = Math.max(0, (cursorUs - clipStartUs) / 1_000_000);
        const extractStart = span.trimStart + driftSec;
        if (extractStart < span.trimEnd - 0.002) {
          const rawPkts = await extractRawAudioPacketsInRange(
            asset.blob,
            track,
            extractStart,
            span.trimEnd,
          );
          const tail = rawPkts[rawPkts.length - 1];
          const expectedEnd = Math.min(span.trimEnd, track.durationSec);
          if (!tail || tail.startSec + tail.durationSec < expectedEnd - 0.05) return null;
          for (const pkt of rawPkts) {
            const pktDurUs = Math.max(1, Math.round(pkt.durationSec * 1_000_000));
            if (cursorUs + Math.round(pktDurUs * 0.5) > clipEndUs) break;
            pushPacket(pkt.data, pktDurUs);
            realPacketCount++;
          }
        }
      }

      if (cursorUs < clipEndUs) {
        appendSilenceUntil(clipEndUs);
      }
    }

    if (realPacketCount === 0 || packets.length === 0) return null;
    appendSilenceUntil(totalDurUs);
    packets[0].description = new Uint8Array(targetTrack.ascBytes);

    return {
      muxerCodec: 'aac',
      codecString: 'mp4a.40.2',
      sampleRate: targetTrack.sampleRate,
      numberOfChannels: targetTrack.channelCount,
      packets,
      usedPassThrough: true,
    };
  };

  const spans = getPassThroughSpans(project);
  if (spans === null) {
    if (diagOut) diagOut.reason = 'a edição de áudio requer mixagem';
    return null;
  }
  const prepared = await buildFromSpans(spans);
  trackCache.clear();
  if (!prepared && diagOut) {
    diagOut.reason = 'as trilhas de áudio precisam ser convertidas';
  }
  return prepared;
}

export type ExportAudioPlan =
  | { mode: 'encoded'; track: PreparedAudioTrack | null; diagnostics: string }
  | { mode: 'record'; audioBuffer: AudioBuffer; diagnostics: string };

async function encodeMixedAudio(
  audioBuffer: AudioBuffer,
  config: AudioEncoderConfig,
  signal?: AbortSignal,
): Promise<PreparedAudioTrack | null> {
  const packets: EncodedAudioPacket[] = [];
  let encoderError: Error | null = null;
  let lastTimestamp = -1;
  let savedDescription: Uint8Array | undefined;
  const sampleRate = config.sampleRate;
  const numberOfChannels = config.numberOfChannels;
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      try {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const raw = metadata?.decoderConfig?.description;
        const description = raw && raw.byteLength >= 2
          ? new Uint8Array(ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw))
          : undefined;
        const timestamp = Math.max(lastTimestamp + 1, Math.max(0, Math.round(chunk.timestamp)));
        lastTimestamp = timestamp;
        const packet = normalizeAacPacket(data, sampleRate, numberOfChannels, description ?? savedDescription);
        savedDescription = packet.description;
        packets.push({ data: packet.data, type: 'key', timestamp,
          duration: Math.max(1, Math.round(chunk.duration ?? (1024 / sampleRate) * 1_000_000)),
          description: packets.length === 0 ? packet.description : undefined });
      } catch (error) {
        encoderError = error instanceof Error ? error : new Error(String(error));
      }
    },
    error: (error) => { encoderError = error; },
  });
  try {
    encoder.configure(config);
    for (let offset = 0; offset < audioBuffer.length; offset += 4096) {
      throwIfExportAborted(signal);
      const queueStarted = performance.now();
      while (encoder.encodeQueueSize > 4) {
        if (encoderError) throw encoderError;
        if (performance.now() - queueStarted > 15_000) throw new Error('O codificador de áudio não respondeu.');
        await waitForExportDelay(4, signal);
      }
      if (encoderError) throw encoderError;
      const count = Math.min(4096, audioBuffer.length - offset);
      const planar = new Float32Array(count * numberOfChannels);
      for (let channel = 0; channel < numberOfChannels; channel++) {
        planar.set(audioBuffer.getChannelData(Math.min(channel, audioBuffer.numberOfChannels - 1))
          .subarray(offset, offset + count), channel * count);
      }
      const audioData = new AudioData({ format: 'f32-planar', sampleRate, numberOfFrames: count,
        numberOfChannels, timestamp: Math.round(offset / sampleRate * 1_000_000), data: planar });
      try { encoder.encode(audioData); } finally { audioData.close(); }
    }
    await waitForExportOperation(encoder.flush(), signal, 30_000, 'O codificador de áudio não concluiu a exportação.');
    if (encoderError || packets.length === 0) return null;
    const encodedEnd = packets[packets.length - 1].timestamp + packets[packets.length - 1].duration;
    if (encodedEnd < audioBuffer.duration * 1_000_000 - 100_000) return null;
    return { muxerCodec: 'aac', codecString: 'mp4a.40.2', sampleRate, numberOfChannels, packets, usedPassThrough: false };
  } catch {
    throwIfExportAborted(signal);
    return null;
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

/** Select a faithful path; a missing AAC encoder must not discard the edited mix. */
export async function prepareExportAudio(
  project: Project,
  mediaMap: Record<string, MediaAsset>,
  duration: number,
  signal?: AbortSignal,
): Promise<ExportAudioPlan> {
  throwIfExportAborted(signal);
  if (!projectHasAudio(project, mediaMap)) return { mode: 'encoded', track: null, diagnostics: 'Projeto sem áudio ativo' };
  const support = await selectSupportedAudioConfig();
  throwIfExportAborted(signal);
  if (!support) {
    const track = await buildPassThroughAacTimeline(project, mediaMap, duration, signal);
    if (track) return { mode: 'encoded', track, diagnostics: 'AAC original preservado, sem alterações de áudio' };
  }
  const mixed = await renderMixedAudioBuffer(project, mediaMap, duration, signal, support?.encoderConfig.sampleRate || 48000);
  if (!mixed) return { mode: 'encoded', track: null, diagnostics: 'Fontes sem faixa de áudio decodificável' };
  if (support) {
    try {
      const track = await encodeMixedAudio(mixed, support.encoderConfig, signal);
      if (track) return { mode: 'encoded', track, diagnostics: `Mix AAC ${(track.sampleRate / 1000).toFixed(1)} kHz` };
    } catch {
      throwIfExportAborted(signal);
    }
  }
  return { mode: 'record', audioBuffer: mixed,
    diagnostics: 'Exportação em tempo real para preservar a mixagem de áudio; formato escolhido conforme o navegador.' };
}
