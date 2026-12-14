import { parseMp4VideoTrackFromBlob } from './mp4VideoDemuxer';

export function exportFrameTiming(index: number, fps: number) {
  const timestamp = Math.round(index * 1_000_000 / fps);
  return { timestamp, duration: Math.round((index + 1) * 1_000_000 / fps) - timestamp };
}

/** A declared frame rate alone does not establish that all frames survived. */
export async function verifyMp4VideoFrames(blob: Blob, frames: number, fps: number): Promise<void> {
  const track = await parseMp4VideoTrackFromBlob(blob);
  if (!track || track.samples.length !== frames || track.samples.some((sample, index) => {
    const expected = exportFrameTiming(index, fps);
    return sample.size <= 0 || sample.offset + sample.size > blob.size ||
      Math.abs(sample.ptsUs - expected.timestamp) > 1 || Math.abs(sample.durationUs - expected.duration) > 1;
  })) {
    throw new Error(`O arquivo não preservou todos os quadros a ${fps} fps. Tente exportar novamente.`);
  }
}

export function requireOfflineFrameExport(fps: number, reason: string): void {
  if (fps === 60) throw new Error(`Não foi possível preservar os 60 fps neste navegador: ${reason}. Tente outro navegador ou dispositivo para exportar a 60 fps.`);
}
