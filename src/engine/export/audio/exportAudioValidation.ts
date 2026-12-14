import { parseMp4AudioTrackFromBlob } from '../../audio/mp4AudioExtractor';

/** Read the finished file, not just the encoder's success callback. */
export async function verifyMp4AudioTrack(blob: Blob, expected: {
  packets: number;
  sampleRate: number;
  numberOfChannels: number;
  duration: number;
}): Promise<void> {
  const track = await parseMp4AudioTrackFromBlob(blob);
  if (!track || track.samples.length !== expected.packets || track.sampleRate !== expected.sampleRate ||
    track.channelCount !== expected.numberOfChannels || track.durationSec < expected.duration - 0.1 ||
    track.samples.some((sample) => sample.size <= 0 || sample.offset + sample.size > blob.size)) {
    throw new Error('O arquivo final não preservou a faixa de áudio completa. Tente exportar novamente.');
  }
}
