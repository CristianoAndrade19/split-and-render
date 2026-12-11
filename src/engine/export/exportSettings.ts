import type { AspectRatioOption, ExportBitratePreset, ExportResolution, ExportSettings, MediaAsset, Project } from '../../types/editor';

const SHORT_EDGE_MAP: Record<ExportResolution, number> = {
  '480p': 480,
  '720p': 720,
  '1080p': 1080,
};

function makeEven(n: number): number {
  const rounded = Math.round(n);
  return rounded % 2 === 0 ? Math.max(2, rounded) : Math.max(2, rounded - 1);
}

export function resolveAspectNumber(
  aspectRatio: AspectRatioOption,
  project: Project,
  mediaMap: Record<string, MediaAsset>,
): number {
  switch (aspectRatio) {
    case '9:16':
      return 9 / 16;
    case '16:9':
      return 16 / 9;
    case '1:1':
      return 1;
    case '4:5':
      return 4 / 5;
    case '4:3':
      return 4 / 3;
    case 'original': {
      const firstClip = project.clips[0];
      const asset = firstClip ? mediaMap[firstClip.mediaId] : undefined;
      if (asset && asset.width > 0 && asset.height > 0) {
        const swapped = firstClip.rotation === 90 || firstClip.rotation === 270;
        return swapped ? asset.height / asset.width : asset.width / asset.height;
      }
      return 9 / 16;
    }
  }
}

export function computeExportDimensions(
  aspect: number,
  resolution: ExportResolution,
): { width: number; height: number } {
  const shortEdge = SHORT_EDGE_MAP[resolution];
  if (aspect >= 1) {
    return {
      width: makeEven(shortEdge * aspect),
      height: makeEven(shortEdge),
    };
  }
  return {
    width: makeEven(shortEdge),
    height: makeEven(shortEdge / aspect),
  };
}

export function getBitrateBps(settings: ExportSettings): number {
  const resScale =
    settings.resolution === '1080p' ? 1 : settings.resolution === '720p' ? 0.55 : 0.3;
  const fpsScale = settings.fps >= 50 ? 1 : 0.72;

  const base1080p60Mbps: Record<Exclude<ExportBitratePreset, 'custom'>, number> = {
    low: 12,
    recommended: 20,
    high: 32,
    ultra: 50,
  };

  if (settings.bitratePreset === 'custom') {
    return Math.round(Math.max(4, Math.min(60, settings.customBitrateMbps)) * 1_000_000);
  }

  const mbps = Math.max(2, base1080p60Mbps[settings.bitratePreset] * resScale * fpsScale);
  return Math.round(mbps * 1_000_000);
}

export function estimateExportSizeMB(durationSec: number, settings: ExportSettings): number {
  if (durationSec <= 0) return 0;
  const videoBps = getBitrateBps(settings);
  const audioBps = 192_000;
  return Number((((videoBps + audioBps) * durationSec) / 8 / (1024 * 1024)).toFixed(1));
}
