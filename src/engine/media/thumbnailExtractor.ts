export interface ExtractedMediaInfo {
  duration: number;
  width: number;
  height: number;
  thumbnails: string[];
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('seeked', done);
      clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, 450);
    video.addEventListener('seeked', done, { once: true });
    try {
      video.currentTime = timeSec;
    } catch {
      done();
    }
  });
}

export async function extractMediaMetadataAndThumbnails(
  objectUrl: string,
  frameCount = 10,
): Promise<ExtractedMediaInfo> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', 'true');
  video.setAttribute('webkit-playsinline', 'true');
  video.preload = 'auto';
  if (objectUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = objectUrl;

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
      reject(new Error('Tempo limite ao carregar vídeo.'));
    }, 12000);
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

  const thumbH = 96;
  const thumbW = Math.max(48, Math.round((width / height) * thumbH));
  const canvas = document.createElement('canvas');
  canvas.width = thumbW;
  canvas.height = thumbH;
  const ctx = canvas.getContext('2d');

  const thumbnails: string[] = [];
  if (ctx) {
    for (let i = 0; i < frameCount; i++) {
      const t = Math.min(
        Math.max(0.05, duration - 0.05),
        Math.max(0.05, ((i + 0.2) / frameCount) * duration),
      );
      await seekVideo(video, t);
      ctx.drawImage(video, 0, 0, thumbW, thumbH);
      thumbnails.push(canvas.toDataURL('image/jpeg', 0.62));
    }
  }

  video.src = '';
  video.remove();

  return { duration, width, height, thumbnails };
}
