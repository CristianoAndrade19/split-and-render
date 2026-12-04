export type HslChannelKey =
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'cyan'
  | 'blue'
  | 'purple'
  | 'magenta';

export interface HslChannelValues {
  hue: number; // -100 to 100
  saturation: number; // -100 to 100
  luminance: number; // -100 to 100
}

export interface CurvePoint {
  x: number; // 0..1
  y: number; // 0..1
}

export type CurveChannelKey = 'master' | 'red' | 'green' | 'blue';

export interface CurvesValues {
  master: CurvePoint[];
  red: CurvePoint[];
  green: CurvePoint[];
  blue: CurvePoint[];
}

export interface ColorWheelValue {
  x: number; // -1..1
  y: number; // -1..1
  luma: number; // -50..50
}

export type ColorWheelKey = 'shadows' | 'midtones' | 'highlights' | 'global';

export interface ColorWheelsValues {
  shadows: ColorWheelValue;
  midtones: ColorWheelValue;
  highlights: ColorWheelValue;
  global: ColorWheelValue;
}

export interface ClipAdjustments {
  // Iluminação & Cor
  brightness: number; // -50..50
  contrast: number; // -50..50
  saturation: number; // -50..50
  brilliance: number; // -50..50 (Luminosidade)
  exposure: number; // -50..50
  highlights: number; // -50..50 (Destaque)
  shadows: number; // -50..50 (Sombra)
  temp: number; // -50..50 (Temperatura)
  tint: number; // -50..50 (Matiz)
  fade: number; // 0..100 (Esmaecer)

  // Detalhes & Efeitos Ópticos
  sharpen: number; // 0..100 (Nitidez)
  clarity: number; // 0..100 (Clareza)
  vignette: number; // -50..50 (Vinheta)
  grain: number; // 0..100 (Granulação)
  aberration: number; // 0..100 (Aberração)

  // Avançados
  hsl: Record<HslChannelKey, HslChannelValues>;
  curves: CurvesValues;
  colorWheels: ColorWheelsValues;
}

export type ScalarAdjustmentKey =
  | 'brightness'
  | 'contrast'
  | 'saturation'
  | 'brilliance'
  | 'exposure'
  | 'sharpen'
  | 'clarity'
  | 'highlights'
  | 'shadows'
  | 'temp'
  | 'tint'
  | 'fade'
  | 'vignette'
  | 'grain'
  | 'aberration';

export type AdjustToolKey =
  | ScalarAdjustmentKey
  | 'hsl'
  | 'curves'
  | 'colorWheels';

export type AnimationInType =
  | 'none'
  | 'fade'
  | 'zoom-in'
  | 'zoom-out'
  | 'slide-left'
  | 'slide-right'
  | 'slide-up'
  | 'slide-down'
  | 'blur'
  | 'flash-black'
  | 'flash-white';

export type AnimationOutType =
  | 'none'
  | 'fade'
  | 'zoom-in'
  | 'zoom-out'
  | 'slide-left'
  | 'slide-right'
  | 'slide-up'
  | 'slide-down'
  | 'blur'
  | 'flash-black'
  | 'flash-white';

export interface ClipAnimation {
  inType: AnimationInType;
  inDuration: number;
  outType: AnimationOutType;
  outDuration: number;
}

export interface MediaAsset {
  id: string;
  name: string;
  blob: Blob;
  objectUrl: string;
  duration: number;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnails: string[];
}

export interface TimelineClip {
  id: string;
  mediaId: string;
  name: string;
  sourceDuration: number;
  trimStart: number;
  trimEnd: number;
  timelineStart: number;
  speed: number;
  volume: number; // 0..2 (1 = 100%)
  muted: boolean;
  mirrorH: boolean;
  rotation: 0 | 90 | 180 | 270;
  scaleMode: 'fit' | 'fill';
  adjustments: ClipAdjustments;
  animation: ClipAnimation;
}

export type AspectRatioOption = 'original' | '9:16' | '16:9' | '1:1' | '4:5' | '4:3';

export type ExportResolution = '480p' | '720p' | '1080p';
export type ExportFps = 24 | 25 | 30 | 50 | 60;
export type ExportBitratePreset = 'low' | 'recommended' | 'high' | 'ultra' | 'custom';

export interface ExportSettings {
  resolution: ExportResolution;
  fps: ExportFps;
  bitratePreset: ExportBitratePreset;
  customBitrateMbps: number;
}

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  aspectRatio: AspectRatioOption;
  clips: TimelineClip[];
  globalAdjustments: ClipAdjustments;
  hasGlobalAdjustmentLayer: boolean;
  globalMuted: boolean;
  exportSettings: ExportSettings;
  thumbnailDataUrl?: string;
}

export type ActiveDrawer =
  | null
  | 'adjust'
  | 'filters'
  | 'animation'
  | 'speed'
  | 'volume'
  | 'aspect';
