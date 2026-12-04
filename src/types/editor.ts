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

export type KeyframeEasing = 'linear' | 'ease-in-out' | 'ease-out' | 'ease-in';

export interface TransformKeyframe {
  id: string;
  time: number; // local seconds inside the clip (0..clipDuration)
  zoom: number; // 1.0..4.0
  panX: number; // -1..1
  panY: number; // -1..1
  rotationDeg: number; // -180..180
  easing: KeyframeEasing;
}

export type CropPreset =
  | 'free'
  | 'original'
  | '9:16'
  | '16:9'
  | '1:1'
  | '4:5'
  | '4:3'
  | '3:4';

export interface ClipCrop {
  left: number; // 0..0.45
  right: number; // 0..0.45
  top: number; // 0..0.45
  bottom: number; // 0..0.45
  fineRotationDeg: number; // -45..45
  preset: CropPreset;
}

export type EffectPresetId =
  | 'none'
  | 'cinema-glow'
  | 'retro-vhs'
  | 'rgb-glitch'
  | 'blur-dream'
  | 'noir-grain';

export interface AdjustmentLayerClip {
  id: string;
  name: string;
  timelineStart: number;
  duration: number;
  adjustments: ClipAdjustments;
  effectPreset: EffectPresetId;
}

export interface AudioTrackClip {
  id: string;
  mediaId: string;
  name: string;
  sourceDuration: number;
  trimStart: number;
  trimEnd: number;
  timelineStart: number;
  volume: number; // 0..2
  muted: boolean;
  fadeIn: number;
  fadeOut: number;
}

export type TextStylePreset =
  | 'classic-outline'
  | 'box-dark'
  | 'yellow-sub'
  | 'cyan-bold'
  | 'clean-white';

export interface TextOverlayClip {
  id: string;
  text: string;
  timelineStart: number;
  duration: number;
  x: number; // 0..1
  y: number; // 0..1
  fontSize: number; // 18..64
  stylePreset: TextStylePreset;
  fadeIn: number;
  fadeOut: number;
}

export interface MediaAsset {
  id: string;
  kind?: 'video' | 'audio';
  name: string;
  blob: Blob;
  objectUrl: string;
  duration: number;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnails: string[];
  waveform?: number[];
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
  mirrorV: boolean;
  rotation: 0 | 90 | 180 | 270;
  scaleMode: 'fit' | 'fill';
  crop: ClipCrop;
  keyframes: TransformKeyframe[];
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
  adjustmentClips: AdjustmentLayerClip[];
  audioClips: AudioTrackClip[];
  textClips: TextOverlayClip[];
  globalAdjustments: ClipAdjustments;
  hasGlobalAdjustmentLayer: boolean;
  globalMuted: boolean;
  exportSettings: ExportSettings;
  thumbnailDataUrl?: string;
}

export type SelectedLayer =
  | { kind: 'video'; id: string }
  | { kind: 'adjustment'; id: string }
  | { kind: 'audio'; id: string }
  | { kind: 'text'; id: string }
  | null;

export type ActiveDrawer =
  | null
  | 'adjust'
  | 'filters'
  | 'animation'
  | 'keyframes'
  | 'crop'
  | 'speed'
  | 'volume'
  | 'aspect'
  | 'audio'
  | 'effects'
  | 'text';
