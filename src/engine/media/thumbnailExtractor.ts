import { backgroundMediaWork } from './backgroundMediaWork';
import { canDecodeAudioInMemory, decodeAudioBlobCached } from '../audio/audioDecodeCache';

export interface FastVideoMeta {
  duration: number;
  width: number;
  height: number;
}

export interface ExtractedAudioInfo {
  duration: number;
  waveform: number[];
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('seeked', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, 700);
    video.addEventListener('seeked', done, { once: true });
    try {
      video.currentTime = timeSec;
    } catch {
      done();
    }
  });
}

/**
 * Fast metadata-only video probe (< 200ms even for huge 4K/1080p60 long videos).
 * Does NOT seek frames, so the editor opens immediately without blocking.
 */
export async function extractVideoMetadataFast(objectUrl: string): Promise<FastVideoMeta> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');
  video.preload = 'metadata';
  if (objectUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = objectUrl;

  try {
    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error('Não foi possível ler os metadados do vídeo.'));
      };
      const timer = window.setTimeout(() => {
        cleanup();
        resolve(); // Graceful fallback instead of failing on slow iCloud downloads
      }, 6000);
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onError);
      };
      if (video.readyState >= 1) {
        cleanup();
        resolve();
        return;
      }
      video.addEventListener('loadedmetadata', onLoaded, { once: true });
      video.addEventListener('error', onError, { once: true });
      video.load();
    });

    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 4;
    const width = video.videoWidth || 1080;
    const height = video.videoHeight || 1920;
    return { duration, width, height };
  } finally {
    video.src = '';
    video.remove();
  }
}

/**
 * Extracts lightweight filmstrip thumbnails asynchronously in the background after the editor is already open.
 */
export async function extractThumbnailsProgressive(
  objectUrl: string,
  duration: number,
  width: number,
  height: number,
  onBatch: (thumbnails: string[]) => void,
  frameCount = 6,
  delayMs = 0,
): Promise<string[]> {
  return backgroundMediaWork.enqueue(() => extractThumbnailsSerial(
    objectUrl, duration, width, height, onBatch, frameCount, delayMs,
  ));
}

async function extractThumbnailsSerial(
  objectUrl: string, duration: number, width: number, height: number,
  onBatch: (thumbnails: string[]) => void, frameCount: number, delayMs: number,
): Promise<string[]> {
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  await backgroundMediaWork.waitForIdle();
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');
  // Use preload="metadata" so 4K/long videos don't buffer gigabytes into RAM just for thumbnails
  video.preload = 'metadata';
  if (objectUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = objectUrl;

  // Keep briefly attached in a 16px low-opacity node so iOS Safari decodes frames cleanly
  video.style.position = 'fixed';
  video.style.width = '16px';
  video.style.height = '16px';
  video.style.opacity = '0.01';
  video.style.pointerEvents = 'none';
  video.style.left = '0';
  video.style.top = '0';
  document.body.appendChild(video);

  const thumbnails: string[] = [];
  try {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        video.removeEventListener('loadedmetadata', done);
        video.removeEventListener('error', done);
        resolve();
      };
      const t = window.setTimeout(done, 4500);
      if (video.readyState >= 1) {
        done();
        return;
      }
      video.addEventListener('loadedmetadata', done, { once: true });
      video.addEventListener('error', done, { once: true });
      video.load();
    });

    const thumbH = 56;
    const thumbW = Math.max(32, Math.round((width / Math.max(1, height)) * thumbH));
    const canvas = document.createElement('canvas');
    canvas.width = thumbW;
    canvas.height = thumbH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return thumbnails;

    for (let i = 0; i < frameCount; i++) {
      await backgroundMediaWork.waitForIdle();
      const t = Math.min(
        Math.max(0.1, duration - 0.1),
        Math.max(0.1, ((i + 0.15) / frameCount) * duration),
      );
      await seekVideo(video, t);
      await backgroundMediaWork.waitForIdle();
      try {
        ctx.drawImage(video, 0, 0, thumbW, thumbH);
        const url = canvas.toDataURL('image/jpeg', 0.52);
        thumbnails.push(url);
        if (i === 0 || i === frameCount - 1 || i % 2 === 1) {
          onBatch([...thumbnails]);
        }
      } catch {
        // Ignore single frame draw errors
      }
      // Yield generously to keep playback decoder smooth on 4K videos
      await new Promise((r) => setTimeout(r, 40));
    }
  } finally {
    video.src = '';
    video.remove();
  }
  return thumbnails;
}

/**
 * Extracts duration + lightweight waveform bars for an uploaded audio file.
 */
export async function extractAudioMetadataAndWaveform(
  blob: Blob,
  objectUrl: string,
): Promise<ExtractedAudioInfo> {
  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.src = objectUrl;

  let duration = 10;
  try {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        audio.removeEventListener('loadedmetadata', done);
        audio.removeEventListener('error', done);
        resolve();
      };
      const t = window.setTimeout(done, 4000);
      if (audio.readyState >= 1) {
        done();
        return;
      }
      audio.addEventListener('loadedmetadata', done, { once: true });
      audio.addEventListener('error', done, { once: true });
      audio.load();
    });
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      duration = audio.duration;
    }
  } finally {
    audio.src = '';
    audio.remove();
  }

  const barCount = 48;
  const fallbackWave = Array.from({ length: barCount }, (_, i) =>
    Number((0.25 + 0.65 * Math.abs(Math.sin(i * 0.55) * Math.cos(i * 0.23))).toFixed(2)),
  );

  // Decode actual peaks for files <= 35 MB to keep mobile memory safe
  if (!canDecodeAudioInMemory(duration, blob.size, 35 * 1024 * 1024)) {
    return { duration, waveform: fallbackWave };
  }

  try {
      const decoded = await decodeAudioBlobCached(blob);
      if (decoded.duration > 0) duration = decoded.duration;
      const ch = decoded.getChannelData(0);
      const step = Math.max(1, Math.floor(ch.length / barCount));
      const wave: number[] = [];
      for (let i = 0; i < barCount; i++) {
        let peak = 0;
        const start = i * step;
        const stride = Math.max(1, Math.floor(step / 64));
        for (let j = 0; j < step && start + j < ch.length; j += stride) {
          const v = Math.abs(ch[start + j]);
          if (v > peak) peak = v;
        }
        wave.push(Math.max(0.12, Math.min(1, Number(peak.toFixed(2)))));
      }
      return { duration, waveform: wave };
  } catch {
    return { duration, waveform: fallbackWave };
  }
}
