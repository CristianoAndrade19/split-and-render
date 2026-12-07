/**
 * Zero-RAM ISO BMFF (MP4 & Apple QuickTime .MOV) audio-only track parser & ADTS AAC extractor.
 *
 * Why this exists:
 * Calling `videoBlob.arrayBuffer()` on a multi-GB 4K60 iPhone .MOV video copies the entire
 * video stream into JS heap RAM just to decode a few MB of AAC audio — triggering an instant
 * iOS Safari Jetsam OOM process kill!
 *
 * Instead, this extractor:
 * 1. Walks top-level box headers using tiny 16-byte `blob.slice()` reads (skipping multi-GB `mdat`).
 * 2. Reads ONLY the `moov` box (~0.5–4 MB) and parses the `'soun'` track (`stsd`/`esds`/`stts`/`stsc`/`stsz`/`stco`/`co64`),
 *    supporting standard MP4 AND Apple QuickTime .MOV sound sample descriptions v0, v1, v2, `wave->esds`, and 64-bit `co64`.
 * 3. Reads ONLY the compressed AAC packets for a requested `[startSec, endSec]` clip window via coalesced
 *    `blob.slice()` calls (skipping 99.7% of 4K video bytes!) and wraps them with 7-byte ADTS headers
 *    so Web Audio `decodeAudioData()` decodes them natively in ~15 MB RAM on iOS Safari & Chrome.
 */

import { ArrayBufferTarget, Muxer } from 'mp4-muxer';

const MAX_MOOV_BYTES = 48 * 1024 * 1024;
const MAX_COALESCE_GAP_BYTES = 64 * 1024;
const MAX_BATCH_READ_BYTES = 4 * 1024 * 1024;
const MAX_EXTRACTED_AUDIO_BYTES = 24 * 1024 * 1024;

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

export interface Mp4AudioSample {
  offset: number;
  size: number;
  startSec: number;
  durationSec: number;
}

export interface Mp4AudioTrackInfo {
  codec: 'mp4a';
  timescale: number;
  sampleRate: number;
  channelCount: number;
  audioObjectType: number; // 2 = AAC-LC
  samplingFreqIndex: number;
  channelConfig: number;
  ascBytes: Uint8Array; // raw MPEG-4 AudioSpecificConfig bytes for mp4-muxer esds
  durationSec: number;
  samples: Mp4AudioSample[];
}

export interface Mp4RawAudioPacket {
  data: Uint8Array;
  startSec: number;
  durationSec: number;
}

/**
 * Synthesizes a 2-byte MPEG-4 AudioSpecificConfig (ASC) for AAC-LC/Main/SSR.
 */
export function buildAudioSpecificConfig(
  audioObjectType: number,
  samplingFreqIndex: number,
  channelConfig: number,
): Uint8Array {
  const aot = Math.max(1, Math.min(31, audioObjectType));
  const sfi = Math.max(0, Math.min(12, samplingFreqIndex));
  const ch = Math.max(1, Math.min(7, channelConfig));
  return new Uint8Array([
    ((aot & 0x1f) << 3) | ((sfi & 0x0f) >> 1),
    ((sfi & 0x01) << 7) | ((ch & 0x0f) << 3),
  ]);
}

/**
 * Returns a spec-compliant ISO/IEC 14496-3 AAC-LC raw_data_block containing 1024 silent PCM samples
 * (zero scalefactor bands + ID_END), used to pad muted clips/gaps during zero-reencode AAC pass-through.
 */
export function buildSilentAacFrame(channelConfig: number): Uint8Array {
  if (channelConfig === 1) {
    // Mono SCE (id_syn_ele=0, max_sfb=0, ID_END=7) -> 32 bits exact
    return new Uint8Array([0x00, 0x00, 0x00, 0x07]);
  }
  // Stereo CPE (id_syn_ele=1, common_window=1, max_sfb=0, ms_mask=0, L+R zero gains, ID_END=7) -> 48 bits exact
  return new Uint8Array([0x21, 0x00, 0x00, 0x00, 0x00, 0x1c]);
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function readUint64(dv: DataView, offset: number): number {
  const hi = dv.getUint32(offset, false);
  const lo = dv.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

interface BoxSlice {
  type: string;
  start: number;
  dataStart: number;
  end: number;
}

function iterChildBoxes(bytes: Uint8Array, dv: DataView, start: number, end: number): BoxSlice[] {
  const out: BoxSlice[] = [];
  let pos = start;
  let guard = 0;
  while (pos + 8 <= end && guard++ < 4096) {
    const size32 = dv.getUint32(pos, false);
    const type = readFourCC(bytes, pos + 4);
    let boxSize = size32;
    let headerSize = 8;
    if (size32 === 1 && pos + 16 <= end) {
      boxSize = readUint64(dv, pos + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - pos;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize || pos + boxSize > end) {
      break;
    }
    out.push({
      type,
      start: pos,
      dataStart: pos + headerSize,
      end: pos + boxSize,
    });
    pos += boxSize;
  }
  return out;
}

export function sampleRateToFreqIndex(sr: number): number {
  let bestIdx = 3; // 48000 Hz default
  let bestDiff = Infinity;
  for (let i = 0; i < AAC_SAMPLE_RATES.length; i++) {
    const diff = Math.abs(AAC_SAMPLE_RATES[i] - sr);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function readDescriptorLength(bytes: Uint8Array, pos: number, end: number): { len: number; next: number } {
  let len = 0;
  let count = 0;
  while (pos < end && count < 4) {
    const b = bytes[pos++];
    len = (len << 7) | (b & 0x7f);
    count++;
    if ((b & 0x80) === 0) break;
  }
  return { len, next: pos };
}

interface ParsedAscInfo {
  audioObjectType: number;
  samplingFreqIndex: number;
  channelConfig: number;
  ascBytes: Uint8Array;
}

function parseEsdsAudioSpecificConfig(
  bytes: Uint8Array,
  start: number,
  end: number,
): ParsedAscInfo | null {
  // esds is a FullBox (4 bytes version + flags) followed by MPEG-4 Elementary Stream Descriptor tree
  let pos = start + 4;
  if (pos + 4 > end) return null;

  const walk = (from: number, limit: number): ParsedAscInfo | null => {
    let p = from;
    let guard = 0;
    while (p + 2 <= limit && guard++ < 64) {
      const tag = bytes[p++];
      const { len, next } = readDescriptorLength(bytes, p, limit);
      p = next;
      const descEnd = Math.min(limit, p + len);
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID (2B) + flags (1B)
        if (p + 3 > descEnd) return null;
        const flags = bytes[p + 2];
        p += 3;
        if (flags & 0x80) p += 2; // streamDependenceFlag
        if (flags & 0x40) {
          // URL_Flag
          if (p < descEnd) p += 1 + bytes[p];
        }
        if (flags & 0x20) p += 2; // OCRstreamFlag
        const found = walk(p, descEnd);
        if (found) return found;
      } else if (tag === 0x04) {
        // DecoderConfigDescriptor: objectTypeIndication(1) + streamType(1) + bufferSizeDB(3) + maxBitrate(4) + avgBitrate(4) = 13B
        if (p + 13 > descEnd) return null;
        const found = walk(p + 13, descEnd);
        if (found) return found;
      } else if (tag === 0x05) {
        // DecoderSpecificInfo -> AudioSpecificConfig (at least 2 bytes)
        if (p + 2 > descEnd) return null;
        const rawAsc = bytes.slice(p, descEnd);
        const b0 = bytes[p];
        const b1 = bytes[p + 1];
        let audioObjectType = (b0 >> 3) & 0x1f;
        let samplingFreqIndex = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
        let channelConfig = (b1 >> 3) & 0x0f;
        // Handle SBR/PS (HE-AAC objectType 5/29): ADTS uses base LC profile (2)
        if (audioObjectType === 5 || audioObjectType === 29) audioObjectType = 2;
        if (audioObjectType < 1 || audioObjectType > 4) audioObjectType = 2;
        if (samplingFreqIndex >= AAC_SAMPLE_RATES.length) samplingFreqIndex = 3;
        if (channelConfig < 1 || channelConfig > 7) channelConfig = 2;
        return {
          audioObjectType,
          samplingFreqIndex,
          channelConfig,
          ascBytes:
            rawAsc.byteLength >= 2 && rawAsc.byteLength <= 16
              ? rawAsc
              : buildAudioSpecificConfig(audioObjectType, samplingFreqIndex, channelConfig),
        };
      }
      p = descEnd;
    }
    return null;
  };

  return walk(pos, end);
}

function findEsdsInBoxes(
  bytes: Uint8Array,
  dv: DataView,
  start: number,
  end: number,
  depth = 0,
): ParsedAscInfo | null {
  if (depth > 4 || start + 8 > end) return null;
  const children = iterChildBoxes(bytes, dv, start, end);
  for (const child of children) {
    if (child.type === 'esds') {
      const asc = parseEsdsAudioSpecificConfig(bytes, child.dataStart, child.end);
      if (asc) return asc;
    } else if (child.type === 'wave' || child.type === 'mp4a') {
      // Apple QuickTime .MOV nests `esds` inside `wave` or `wave -> mp4a -> esds`
      const nested = findEsdsInBoxes(bytes, dv, child.dataStart, child.end, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function parseMp4aStsd(
  bytes: Uint8Array,
  dv: DataView,
  dataStart: number,
  end: number,
): {
  sampleRate: number;
  channelCount: number;
  audioObjectType: number;
  samplingFreqIndex: number;
  channelConfig: number;
  ascBytes: Uint8Array;
} | null {
  // stsd FullBox: version/flags (4) + entryCount (4)
  if (dataStart + 8 > end) return null;
  const entryCount = dv.getUint32(dataStart + 4, false);
  let pos = dataStart + 8;

  for (let i = 0; i < entryCount && pos + 8 <= end; i++) {
    const entrySize = dv.getUint32(pos, false);
    const format = readFourCC(bytes, pos + 4);
    const entryEnd = Math.min(end, pos + entrySize);
    if (entrySize < 36 || entryEnd > end) break;

    if (format === 'mp4a') {
      const version = dv.getUint16(pos + 16, false);
      let channelCount = dv.getUint16(pos + 24, false) || 2;
      let sampleRate = dv.getUint32(pos + 32, false) >>> 16;
      let childStart = pos + 36;

      if (version === 1) {
        // QuickTime Sound Sample Description v1 adds 16 bytes
        childStart = pos + 52;
      } else if (version === 2) {
        // QuickTime Sound Sample Description v2: float64 sampleRate at +40, uint32 channels at +48, children at +72
        if (pos + 72 <= entryEnd) {
          const srDouble = dv.getFloat64(pos + 40, false);
          if (Number.isFinite(srDouble) && srDouble >= 8000 && srDouble <= 192000) {
            sampleRate = Math.round(srDouble);
          }
          const ch32 = dv.getUint32(pos + 48, false);
          if (ch32 >= 1 && ch32 <= 8) channelCount = ch32;
          childStart = pos + 72;
        }
      }

      if (!sampleRate || sampleRate < 8000) sampleRate = 48000;

      // Search child boxes (including Apple QuickTime `wave -> esds` and `wave -> mp4a -> esds`)
      let asc = findEsdsInBoxes(bytes, dv, childStart, entryEnd);

      // Fallback bounded byte scan for `'esds'` inside the mp4a sample entry if padding differs
      if (!asc) {
        for (let scan = pos + 36; scan + 16 <= entryEnd; scan++) {
          if (
            bytes[scan + 4] === 0x65 && // 'e'
            bytes[scan + 5] === 0x73 && // 's'
            bytes[scan + 6] === 0x64 && // 'd'
            bytes[scan + 7] === 0x73 // 's'
          ) {
            const bSize = dv.getUint32(scan, false);
            if (bSize >= 16 && scan + bSize <= entryEnd) {
              asc = parseEsdsAudioSpecificConfig(bytes, scan + 8, scan + bSize);
              if (asc) break;
            }
          }
        }
      }

      const samplingFreqIndex = asc ? asc.samplingFreqIndex : sampleRateToFreqIndex(sampleRate);
      const channelConfig = asc ? asc.channelConfig : Math.max(1, Math.min(7, channelCount));
      const audioObjectType = asc ? asc.audioObjectType : 2;
      const resolvedSr = AAC_SAMPLE_RATES[samplingFreqIndex] ?? sampleRate;
      const ascBytes =
        asc?.ascBytes ?? buildAudioSpecificConfig(audioObjectType, samplingFreqIndex, channelConfig);

      return {
        sampleRate: resolvedSr,
        channelCount: channelConfig,
        audioObjectType,
        samplingFreqIndex,
        channelConfig,
        ascBytes,
      };
    }

    pos = entryEnd;
  }

  return null;
}

/**
 * Pure parser for a raw `moov` box buffer (separated for deterministic unit testing).
 */
export function parseMp4MoovAudioTrack(moovBuffer: ArrayBuffer): Mp4AudioTrackInfo | null {
  const bytes = new Uint8Array(moovBuffer);
  const dv = new DataView(moovBuffer);
  const topBoxes = iterChildBoxes(bytes, dv, 0, bytes.byteLength);

  for (const trak of topBoxes) {
    if (trak.type !== 'trak') continue;
    const trakChildren = iterChildBoxes(bytes, dv, trak.dataStart, trak.end);
    const mdia = trakChildren.find((b) => b.type === 'mdia');
    if (!mdia) continue;

    const mdiaChildren = iterChildBoxes(bytes, dv, mdia.dataStart, mdia.end);
    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handlerType = readFourCC(bytes, hdlr.dataStart + 8);
    if (handlerType !== 'soun') continue;

    const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
    let timescale = 48000;
    if (mdhd && mdhd.dataStart + 16 <= mdhd.end) {
      const mdhdVer = bytes[mdhd.dataStart];
      if (mdhdVer === 1 && mdhd.dataStart + 24 <= mdhd.end) {
        timescale = dv.getUint32(mdhd.dataStart + 20, false) || 48000;
      } else {
        timescale = dv.getUint32(mdhd.dataStart + 12, false) || 48000;
      }
    }

    const minf = mdiaChildren.find((b) => b.type === 'minf');
    if (!minf) continue;
    const stbl = iterChildBoxes(bytes, dv, minf.dataStart, minf.end).find((b) => b.type === 'stbl');
    if (!stbl) continue;
    const stblChildren = iterChildBoxes(bytes, dv, stbl.dataStart, stbl.end);

    const stsd = stblChildren.find((b) => b.type === 'stsd');
    const stts = stblChildren.find((b) => b.type === 'stts');
    const stsc = stblChildren.find((b) => b.type === 'stsc');
    const stsz = stblChildren.find((b) => b.type === 'stsz');
    const stco = stblChildren.find((b) => b.type === 'stco');
    const co64 = stblChildren.find((b) => b.type === 'co64');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

    const codecInfo = parseMp4aStsd(bytes, dv, stsd.dataStart, stsd.end);
    if (!codecInfo) continue;

    // 1. Parse stsz (sample byte sizes)
    if (stsz.dataStart + 12 > stsz.end) continue;
    const uniformSize = dv.getUint32(stsz.dataStart + 4, false);
    const sampleCount = dv.getUint32(stsz.dataStart + 8, false);
    if (sampleCount === 0 || sampleCount > 5_000_000) continue;

    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sampleSizes.fill(uniformSize);
    } else {
      if (stsz.dataStart + 12 + sampleCount * 4 > stsz.end) continue;
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = dv.getUint32(stsz.dataStart + 12 + i * 4, false);
      }
    }

    // 2. Parse stco / co64 (chunk file offsets)
    const chunkOffsets: number[] = [];
    if (co64) {
      const count = dv.getUint32(co64.dataStart + 4, false);
      if (co64.dataStart + 8 + count * 8 > co64.end) continue;
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(readUint64(dv, co64.dataStart + 8 + i * 8));
      }
    } else if (stco) {
      const count = dv.getUint32(stco.dataStart + 4, false);
      if (stco.dataStart + 8 + count * 4 > stco.end) continue;
      for (let i = 0; i < count; i++) {
        chunkOffsets.push(dv.getUint32(stco.dataStart + 8 + i * 4, false));
      }
    }
    if (chunkOffsets.length === 0) continue;

    // 3. Parse stsc (sample-to-chunk runs) -> compute file byte offset of every sample
    const stscCount = dv.getUint32(stsc.dataStart + 4, false);
    if (stsc.dataStart + 8 + stscCount * 12 > stsc.end) continue;
    const stscEntries: { firstChunk: number; samplesPerChunk: number }[] = [];
    for (let i = 0; i < stscCount; i++) {
      const base = stsc.dataStart + 8 + i * 12;
      stscEntries.push({
        firstChunk: dv.getUint32(base, false),
        samplesPerChunk: dv.getUint32(base + 4, false),
      });
    }

    const sampleOffsets = new Float64Array(sampleCount);
    let sampleIdx = 0;
    for (let runIdx = 0; runIdx < stscEntries.length && sampleIdx < sampleCount; runIdx++) {
      const run = stscEntries[runIdx];
      const nextFirstChunk =
        runIdx + 1 < stscEntries.length ? stscEntries[runIdx + 1].firstChunk : chunkOffsets.length + 1;
      for (
        let chunk1Based = run.firstChunk;
        chunk1Based < nextFirstChunk && chunk1Based <= chunkOffsets.length && sampleIdx < sampleCount;
        chunk1Based++
      ) {
        let byteCursor = chunkOffsets[chunk1Based - 1];
        for (let k = 0; k < run.samplesPerChunk && sampleIdx < sampleCount; k++) {
          sampleOffsets[sampleIdx] = byteCursor;
          byteCursor += sampleSizes[sampleIdx];
          sampleIdx++;
        }
      }
    }
    const validCount = sampleIdx;
    if (validCount === 0) continue;

    // 4. Parse stts (time-to-sample) -> compute exact startSec & durationSec per sample
    const sttsCount = dv.getUint32(stts.dataStart + 4, false);
    if (stts.dataStart + 8 + sttsCount * 8 > stts.end) continue;
    const samples: Mp4AudioSample[] = new Array(validCount);
    let tsTicks = 0;
    let sIdx = 0;
    for (let i = 0; i < sttsCount && sIdx < validCount; i++) {
      const cnt = dv.getUint32(stts.dataStart + 8 + i * 8, false);
      const delta = dv.getUint32(stts.dataStart + 12 + i * 8, false);
      const durSec = delta / timescale;
      for (let k = 0; k < cnt && sIdx < validCount; k++) {
        samples[sIdx] = {
          offset: sampleOffsets[sIdx],
          size: sampleSizes[sIdx],
          startSec: tsTicks / timescale,
          durationSec: durSec,
        };
        tsTicks += delta;
        sIdx++;
      }
    }
    // Fill any tail samples with standard 1024-sample AAC frame duration if stts ended early
    const fallbackDur = 1024 / codecInfo.sampleRate;
    while (sIdx < validCount) {
      samples[sIdx] = {
        offset: sampleOffsets[sIdx],
        size: sampleSizes[sIdx],
        startSec: tsTicks / timescale,
        durationSec: fallbackDur,
      };
      tsTicks += Math.round(fallbackDur * timescale);
      sIdx++;
    }

    return {
      codec: 'mp4a',
      timescale,
      sampleRate: codecInfo.sampleRate,
      channelCount: codecInfo.channelCount,
      audioObjectType: codecInfo.audioObjectType,
      samplingFreqIndex: codecInfo.samplingFreqIndex,
      channelConfig: codecInfo.channelConfig,
      ascBytes: codecInfo.ascBytes,
      durationSec: tsTicks / timescale,
      samples,
    };
  }

  return null;
}

/**
 * Scans ONLY top-level box headers of a multi-GB MP4/MOV Blob via tiny 16-byte `blob.slice()` reads,
 * locates `moov`, and parses its audio track sample table without reading the huge `mdat` video stream!
 */
export async function parseMp4AudioTrackFromBlob(blob: Blob): Promise<Mp4AudioTrackInfo | null> {
  try {
    let offset = 0;
    let guard = 0;
    while (offset + 8 <= blob.size && guard++ < 256) {
      const hdrBuf = await blob.slice(offset, Math.min(blob.size, offset + 16)).arrayBuffer();
      if (hdrBuf.byteLength < 8) break;
      const bytes = new Uint8Array(hdrBuf);
      const dv = new DataView(hdrBuf);
      const size32 = dv.getUint32(0, false);
      const type = readFourCC(bytes, 4);

      let boxSize = size32;
      let headerSize = 8;
      if (size32 === 1 && hdrBuf.byteLength >= 16) {
        boxSize = readUint64(dv, 8);
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = blob.size - offset;
      }

      if (!Number.isFinite(boxSize) || boxSize < headerSize) break;

      if (type === 'moov') {
        const dataLen = Math.min(blob.size, offset + boxSize) - (offset + headerSize);
        if (dataLen <= 0 || dataLen > MAX_MOOV_BYTES) return null;
        const moovBuf = await blob
          .slice(offset + headerSize, offset + headerSize + dataLen)
          .arrayBuffer();
        return parseMp4MoovAudioTrack(moovBuf);
      }

      offset += boxSize;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Builds a 7-byte ADTS header for a single raw AAC frame.
 */
export function writeAdtsHeader(
  out: Uint8Array,
  pos: number,
  aacFrameBytes: number,
  audioObjectType: number,
  samplingFreqIndex: number,
  channelConfig: number,
) {
  const frameLen = aacFrameBytes + 7;
  const profile = Math.max(0, Math.min(3, audioObjectType - 1)); // AAC-LC: 2 -> 1
  out[pos] = 0xff;
  out[pos + 1] = 0xf1; // MPEG-4, Layer 0, protection_absent = 1 (no CRC)
  out[pos + 2] =
    ((profile & 0x03) << 6) | ((samplingFreqIndex & 0x0f) << 2) | ((channelConfig >> 2) & 0x01);
  out[pos + 3] = ((channelConfig & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  out[pos + 4] = (frameLen >> 3) & 0xff;
  out[pos + 5] = ((frameLen & 0x07) << 5) | 0x1f;
  out[pos + 6] = 0xfc;
}

/**
 * Extracts ONLY the AAC audio frames overlapping `[startSec, endSec]` from a potentially multi-GB
 * MP4/MOV Blob using coalesced `blob.slice()` reads, returning a compact ADTS AAC buffer (~16 KB/sec)
 * ready for `AudioContext.decodeAudioData()`!
 */
export async function extractAudioRangeAsAdts(
  blob: Blob,
  track: Mp4AudioTrackInfo,
  startSec: number,
  endSec: number,
): Promise<{ adtsBuffer: ArrayBuffer; actualStartSec: number } | null> {
  const { samples } = track;
  if (samples.length === 0) return null;

  const padStart = Math.max(0, startSec - 0.08);
  const padEnd = Math.min(track.durationSec + 0.1, endSec + 0.08);

  // Binary search first sample whose end >= padStart
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].startSec + samples[mid].durationSec < padStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const firstIdx = lo;

  let lastIdx = firstIdx;
  let totalAdtsBytes = 0;
  while (lastIdx < samples.length && samples[lastIdx].startSec <= padEnd) {
    const sz = samples[lastIdx].size;
    if (sz > 0) {
      totalAdtsBytes += 7 + sz;
      if (totalAdtsBytes > MAX_EXTRACTED_AUDIO_BYTES) break;
    }
    lastIdx++;
  }
  lastIdx = Math.max(firstIdx, lastIdx - 1);
  if (totalAdtsBytes === 0) return null;

  // Group nearby audio samples into coalesced byte-range batches (skipping multi-MB 4K video chunks!)
  interface ReadBatch {
    fileStart: number;
    fileEnd: number;
    sampleIndices: number[];
  }
  const batches: ReadBatch[] = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const s = samples[i];
    if (s.size <= 0 || s.offset < 0 || s.offset + s.size > blob.size) continue;
    const prev = batches[batches.length - 1];
    if (
      prev &&
      s.offset >= prev.fileEnd &&
      s.offset - prev.fileEnd <= MAX_COALESCE_GAP_BYTES &&
      s.offset + s.size - prev.fileStart <= MAX_BATCH_READ_BYTES
    ) {
      prev.fileEnd = s.offset + s.size;
      prev.sampleIndices.push(i);
    } else {
      batches.push({
        fileStart: s.offset,
        fileEnd: s.offset + s.size,
        sampleIndices: [i],
      });
    }
  }

  const out = new Uint8Array(totalAdtsBytes);
  let writePos = 0;

  for (const batch of batches) {
    const chunkBuf = await blob.slice(batch.fileStart, batch.fileEnd).arrayBuffer();
    const chunkBytes = new Uint8Array(chunkBuf);
    for (const idx of batch.sampleIndices) {
      const s = samples[idx];
      const rel = s.offset - batch.fileStart;
      if (rel < 0 || rel + s.size > chunkBytes.byteLength) continue;
      if (writePos + 7 + s.size > out.byteLength) break;
      writeAdtsHeader(
        out,
        writePos,
        s.size,
        track.audioObjectType,
        track.samplingFreqIndex,
        track.channelConfig,
      );
      writePos += 7;
      out.set(chunkBytes.subarray(rel, rel + s.size), writePos);
      writePos += s.size;
    }
  }

  if (writePos === 0) return null;
  const finalBuf = writePos === out.byteLength ? out.buffer : out.slice(0, writePos).buffer;
  return {
    adtsBuffer: finalBuf,
    actualStartSec: samples[firstIdx].startSec,
  };
}

/**
 * Extracts raw compressed AAC access units overlapping `[startSec, endSec]` directly via coalesced
 * `blob.slice()` reads (ZERO decoding, ZERO re-encoding, ZERO AudioEncoder required!).
 * Used for lossless direct AAC pass-through on iOS 16–18 Safari where WebCodecs `AudioEncoder` is absent.
 */
export async function extractRawAudioPacketsInRange(
  blob: Blob,
  track: Mp4AudioTrackInfo,
  startSec: number,
  endSec: number,
  maxBytes = MAX_EXTRACTED_AUDIO_BYTES,
): Promise<Mp4RawAudioPacket[]> {
  const { samples } = track;
  if (samples.length === 0 || endSec <= startSec + 0.001) return [];

  // Binary search first sample whose end >= startSec
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid].startSec + samples[mid].durationSec <= startSec + 0.0005) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const firstIdx = lo;

  let lastIdx = firstIdx;
  let totalBytes = 0;
  while (lastIdx < samples.length && samples[lastIdx].startSec < endSec - 0.0005) {
    const sz = samples[lastIdx].size;
    if (sz > 0) {
      if (totalBytes + sz > maxBytes) break;
      totalBytes += sz;
    }
    lastIdx++;
  }
  lastIdx = Math.max(firstIdx, lastIdx - 1);
  if (totalBytes === 0) return [];

  interface ReadBatch {
    fileStart: number;
    fileEnd: number;
    sampleIndices: number[];
  }
  const batches: ReadBatch[] = [];
  for (let i = firstIdx; i <= lastIdx; i++) {
    const s = samples[i];
    if (s.size <= 0 || s.offset < 0 || s.offset + s.size > blob.size) continue;
    if (s.startSec >= endSec - 0.0005) break;
    const prev = batches[batches.length - 1];
    if (
      prev &&
      s.offset >= prev.fileEnd &&
      s.offset - prev.fileEnd <= MAX_COALESCE_GAP_BYTES &&
      s.offset + s.size - prev.fileStart <= MAX_BATCH_READ_BYTES
    ) {
      prev.fileEnd = s.offset + s.size;
      prev.sampleIndices.push(i);
    } else {
      batches.push({
        fileStart: s.offset,
        fileEnd: s.offset + s.size,
        sampleIndices: [i],
      });
    }
  }

  const packets: Mp4RawAudioPacket[] = [];
  for (const batch of batches) {
    const chunkBuf = await blob.slice(batch.fileStart, batch.fileEnd).arrayBuffer();
    const chunkBytes = new Uint8Array(chunkBuf);
    for (const idx of batch.sampleIndices) {
      const s = samples[idx];
      const rel = s.offset - batch.fileStart;
      if (rel < 0 || rel + s.size > chunkBytes.byteLength) continue;
      const pktData = new Uint8Array(s.size);
      pktData.set(chunkBytes.subarray(rel, rel + s.size));
      packets.push({
        data: pktData,
        startSec: s.startSec,
        durationSec: s.durationSec > 0 ? s.durationSec : 1024 / track.sampleRate,
      });
    }
  }

  return packets;
}

/**
 * Wraps only the extracted AAC packets for `[startSec, endSec]` inside a tiny audio-only MP4 buffer.
 * Used as an automatic CoreAudio fallback whenever raw ADTS `decodeAudioData` rejects on iOS Safari.
 */
export async function extractAudioRangeAsMp4(
  blob: Blob,
  track: Mp4AudioTrackInfo,
  startSec: number,
  endSec: number,
): Promise<{ mp4Buffer: ArrayBuffer; actualStartSec: number } | null> {
  const padStart = Math.max(0, startSec - 0.08);
  const padEnd = Math.min(track.durationSec + 0.1, endSec + 0.08);
  const packets = await extractRawAudioPacketsInRange(blob, track, padStart, padEnd);
  if (packets.length === 0) return null;

  const actualStartSec = packets[0].startSec;
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    audio: {
      codec: 'aac',
      numberOfChannels: Math.max(1, track.channelCount),
      sampleRate: track.sampleRate,
    },
    fastStart: 'in-memory',
  });

  let tsUs = 0;
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    const durUs = Math.max(1, Math.round(pkt.durationSec * 1_000_000));
    const meta: EncodedAudioChunkMetadata | undefined =
      i === 0 && track.ascBytes.length > 0
        ? {
            decoderConfig: {
              codec: 'mp4a.40.2',
              sampleRate: track.sampleRate,
              numberOfChannels: Math.max(1, track.channelCount),
              description: track.ascBytes,
            },
          }
        : undefined;
    muxer.addAudioChunkRaw(pkt.data, 'key', tsUs, durUs, meta);
    tsUs += durUs;
  }
  muxer.finalize();
  return {
    mp4Buffer: target.buffer,
    actualStartSec,
  };
}

/**
 * Shared zero-RAM audio window decoder for multi-GB MP4/MOV clips:
 * 1) Tries ADTS slice decode first, 2) falls back to audio-only MP4 container slice,
 * 3) falls back to full arrayBuffer only for non-MP4 blobs <= `maxFullFallbackBytes`.
 */
export async function decodeClipAudioRangeFromBlob(
  blob: Blob,
  sizeBytes: number,
  trimStart: number,
  trimEnd: number,
  decodeAudioData: (buf: ArrayBuffer) => Promise<AudioBuffer>,
  trackCache: Map<string, Mp4AudioTrackInfo | null>,
  mediaId: string,
  maxFullFallbackBytes = 120 * 1024 * 1024,
): Promise<{ buffer: AudioBuffer; bufferOffsetSec: number } | null> {
  let track = trackCache.get(mediaId);
  if (track === undefined) {
    track = await parseMp4AudioTrackFromBlob(blob);
    trackCache.set(mediaId, track);
  }

  if (track) {
    try {
      const adts = await extractAudioRangeAsAdts(blob, track, trimStart, trimEnd);
      if (adts) {
        const buffer = await decodeAudioData(adts.adtsBuffer);
        return { buffer, bufferOffsetSec: adts.actualStartSec };
      }
    } catch {
      // Fallback to wrapped audio-only MP4 below
    }
    try {
      const mp4 = await extractAudioRangeAsMp4(blob, track, trimStart, trimEnd);
      if (mp4) {
        const buffer = await decodeAudioData(mp4.mp4Buffer);
        return { buffer, bufferOffsetSec: mp4.actualStartSec };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (sizeBytes <= maxFullFallbackBytes) {
    try {
      const arrBuf = await blob.arrayBuffer();
      const buffer = await decodeAudioData(arrBuf);
      return { buffer, bufferOffsetSec: 0 };
    } catch {
      return null;
    }
  }
  return null;
}
