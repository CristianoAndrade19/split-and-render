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

  sharpen: number; // 0..100 (Nitidez)
  clarity: number; // 0..100 (Clareza)
  vignette: number; // -50..50 (Vinheta)
  grain: number; // 0..100 (Granulação)
  aberration: number; // 0..100 (Aberração)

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
  zoom: number; // 1.0..6.0
  panX: number; // -MAX_KEYFRAME_ZOOM..MAX_KEYFRAME_ZOOM
  panY: number; // -MAX_KEYFRAME_ZOOM..MAX_KEYFRAME_ZOOM
  rotationDeg: number; // -180..180
  easing: KeyframeEasing;
}

export interface KeyframePoseClipboard {
  zoom: number;
  panX: number;
  panY: number;
  rotationDeg: number;
  easing: KeyframeEasing;
  sourcePinId?: string;
  sourceTime?: number;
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

// ---- Speed Ramps (Curva de Velocidade) ----
export type SpeedRampPresetId =
  | 'none'
  | 'custom'
  | 'montage'
  | 'hero'
  | 'bullet'
  | 'flash-in'
  | 'flash-out'
  | 'jump-cut';

export interface SpeedRampPoint {
  t: number; // 0..1 normalized source progress
  speed: number; // 0.2..5.0
}

export interface SpeedRampConfig {
  enabled: boolean;
  preset: SpeedRampPresetId;
  points: SpeedRampPoint[];
}

// ---- Lightroom-Style Masks (por clipe, camada de ajuste ou vídeo inteiro) ----
export type MaskShapeType = 'none' | 'linear' | 'radial' | 'rect' | 'split';

export interface MaskConfig {
  type: MaskShapeType;
  x: number; // 0..1 center X
  y: number; // 0..1 center Y
  width: number; // 0.05..1.0 radius/half-width
  height: number; // 0.05..1.0 radius/half-height
  angleDeg: number; // -180..180
  feather: number; // 0..100
  invert: boolean;
  mode: 'adjustment' | 'cutout'; // adjustment = Lightroom selective color/light, cutout = alpha crop
}

// ---- Transitions between cuts ----
export type TransitionType =
  | 'none'
  | 'dissolve'
  | 'zoom-in'
  | 'zoom-out'
  | 'slide-left'
  | 'slide-right'
  | 'slide-up'
  | 'flash-black'
  | 'flash-white'
  | 'glitch'
  | 'spin';

export interface ClipTransition {
  type: TransitionType;
  duration: number; // 0.1..2.0 seconds
}

// ---- Canvas Background Fill (Preencher Bordas / Fundo) ----
export type CanvasBackgroundMode = 'black' | 'blur' | 'color' | 'gradient' | 'image';

export interface CanvasBackground {
  mode: CanvasBackgroundMode;
  color: string; // hex e.g. '#0f172a'
  gradientColor2: string; // hex
  gradientAngleDeg: number; // 0..360
  blurStrength: number; // 0..100
  imageMediaId?: string;
}

// ---- Overlays / Picture-in-Picture (Sobreposição) ----
export type BlendModeType =
  | 'normal'
  | 'screen'
  | 'multiply'
  | 'overlay'
  | 'lighten'
  | 'darken'
  | 'soft-light';

export interface OverlayClip {
  id: string;
  mediaId: string;
  kind: 'video' | 'image';
  name: string;
  sourceDuration: number;
  trimStart: number;
  trimEnd: number;
  timelineStart: number;
  x: number; // 0..1 center
  y: number; // 0..1 center
  scale: number; // 0.15..2.0
  rotationDeg: number; // -180..180
  opacity: number; // 0..1
  blendMode: BlendModeType;
  mask: MaskConfig;
  adjustments?: ClipAdjustments;
  volume: number;
  muted: boolean;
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
  mask: MaskConfig;
  ignoreBakedClips?: boolean;
}

// ---- Audio Track Clips with Beat Detection & Auto-Ducking / Volume Keyframes ----
export interface VolumeKeyframe {
  id: string;
  time: number; // local seconds inside audio clip
  volume: number; // 0..2
}

export interface AudioDuckingConfig {
  enabled: boolean;
  reductionPct: number; // 10..95 (% reduced during video speech)
  threshold: number; // 0.02..0.4 (RMS speech threshold)
  attackSec: number; // 0.05..0.8
  releaseSec: number; // 0.1..1.5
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
  beats: number[]; // source timestamps in seconds
  bpm?: number;
  ducking: AudioDuckingConfig;
  volumeKeyframes: VolumeKeyframe[];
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
  kind?: 'video' | 'audio' | 'image';
  name: string;
  fileName?: string;
  lastModified?: number;
  blob: Blob;
  objectUrl: string;
  duration: number;
  width: number;
  height: number;
  sizeBytes: number;
  thumbnails: string[];
  waveform?: number[];
}

export interface MediaReferenceMeta {
  id: string;
  kind: 'video' | 'audio' | 'image';
  name: string;
  fileName: string;
  duration: number;
  sizeBytes: number;
  lastModified: number;
  width: number;
  height: number;
  persistedInDb: boolean;
  thumbnail?: string;
}

export type FrameInterpolationMode = 'none' | 'blend' | 'optical-flow';

export interface TimelineClip {
  id: string;
  mediaId: string;
  name: string;
  sourceDuration: number;
  trimStart: number;
  trimEnd: number;
  timelineStart: number;
  speed: number;
  speedRamp: SpeedRampConfig;
  frameInterpolation?: FrameInterpolationMode;
  reversed: boolean;
  isFreezeFrame: boolean;
  volume: number; // 0..2 (1 = 100%)
  muted: boolean;
  mirrorH: boolean;
  mirrorV: boolean;
  rotation: 0 | 90 | 180 | 270;
  scaleMode: 'fit' | 'fill';
  crop: ClipCrop;
  mask: MaskConfig;
  keyframes: TransformKeyframe[];
  adjustments: ClipAdjustments;
  effectPresets?: EffectPresetId[];
  hasBakedEffects?: boolean;
  animation: ClipAnimation;
  transitionOut?: ClipTransition; // transition from this clip to the next clip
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
  frameInterpolation?: FrameInterpolationMode;
}

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  aspectRatio: AspectRatioOption;
  canvasBackground: CanvasBackground;
  clips: TimelineClip[];
  overlayClips: OverlayClip[];
  adjustmentClips: AdjustmentLayerClip[];
  audioClips: AudioTrackClip[];
  textClips: TextOverlayClip[];
  globalAdjustments: ClipAdjustments;
  globalMask: MaskConfig;
  hasGlobalAdjustmentLayer: boolean;
  globalMuted: boolean;
  exportSettings: ExportSettings;
  mediaCatalog?: Record<string, MediaReferenceMeta>;
  thumbnailDataUrl?: string;
}

export type SelectedLayer =
  | { kind: 'video'; id: string }
  | { kind: 'overlay'; id: string }
  | { kind: 'adjustment'; id: string }
  | { kind: 'audio'; id: string }
  | { kind: 'text'; id: string }
  | null;

export type SelectedLayerItem = NonNullable<SelectedLayer>;

export type ClipboardLayerItem =
  | { kind: 'video'; clip: TimelineClip }
  | { kind: 'adjustment'; clip: AdjustmentLayerClip }
  | { kind: 'text'; clip: TextOverlayClip }
  | { kind: 'overlay'; clip: OverlayClip }
  | { kind: 'audio'; clip: AudioTrackClip };

export type ActiveDrawer =
  | null
  | 'adjust'
  | 'filters'
  | 'animation'
  | 'keyframes'
  | 'crop'
  | 'speed'
  | 'mask'
  | 'transition'
  | 'overlay'
  | 'canvas'
  | 'volume'
  | 'aspect'
  | 'audio'
  | 'effects'
  | 'text'
  | 'color-match';
