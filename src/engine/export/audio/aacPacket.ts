import { buildAudioSpecificConfig, sampleRateToFreqIndex } from '../../audio/mp4AudioExtractor';

/** MP4 stores raw AAC access units; ADTS headers belong to a transport stream. */
export function normalizeAacPacket(
  data: Uint8Array,
  sampleRate: number,
  channels: number,
  description?: Uint8Array,
): { data: Uint8Array; description: Uint8Array } {
  if (data.byteLength === 0) throw new Error('O codificador retornou um pacote de áudio vazio.');
  const frequency = sampleRateToFreqIndex(sampleRate);
  let config = description && description.byteLength >= 2 ? description : undefined;
  if (data.length >= 2 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0) {
    const headerSize = data[1] & 1 ? 7 : 9;
    if (data.length < headerSize) throw new Error('Cabeçalho de áudio AAC incompleto.');
    const objectType = (data[2] >> 6) + 1;
    const freqIndex = (data[2] >> 2) & 0x0f;
    const channelConfig = ((data[2] & 1) << 2) | (data[3] >> 6);
    const frameLength = ((data[3] & 3) << 11) | (data[4] << 3) | (data[5] >> 5);
    if (objectType !== 2 || freqIndex !== frequency || channelConfig !== channels ||
      frameLength !== data.length || frameLength <= headerSize || (data[6] & 3) !== 0) {
      throw new Error('O codificador retornou um formato AAC incompatível com a mixagem.');
    }
    config = buildAudioSpecificConfig(objectType, freqIndex, channelConfig);
    data = data.slice(headerSize);
  }
  config ??= buildAudioSpecificConfig(2, frequency, channels);
  if ((config[0] >> 3) !== 2 || (((config[0] & 7) << 1) | (config[1] >> 7)) !== frequency ||
    ((config[1] >> 3) & 15) !== channels) {
    throw new Error('A configuração AAC não corresponde à frequência e aos canais da mixagem.');
  }
  return { data, description: config };
}
