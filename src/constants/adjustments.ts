import type {
  AdjustToolKey,
  AnimationInType,
  AnimationOutType,
  ClipAdjustments,
  ColorWheelKey,
  CurvesValues,
  EffectPresetId,
  HslChannelKey,
  HslChannelValues,
  ScalarAdjustmentKey,
} from '../types/editor';

export const HSL_CHANNELS: {
  key: HslChannelKey;
  label: string;
  hex: string;
  centerHueDeg: number;
}[] = [
  { key: 'red', label: 'Vermelho', hex: '#FF3B30', centerHueDeg: 0 },
  { key: 'orange', label: 'Laranja', hex: '#FF9500', centerHueDeg: 30 },
  { key: 'yellow', label: 'Amarelo', hex: '#FFCC00', centerHueDeg: 60 },
  { key: 'green', label: 'Verde', hex: '#34C759', centerHueDeg: 120 },
  { key: 'cyan', label: 'Ciano', hex: '#00E5DF', centerHueDeg: 180 },
  { key: 'blue', label: 'Azul', hex: '#007AFF', centerHueDeg: 225 },
  { key: 'purple', label: 'Roxo', hex: '#AF52DE', centerHueDeg: 275 },
  { key: 'magenta', label: 'Magenta', hex: '#FF2D55', centerHueDeg: 315 },
];

export const CURVE_CHANNELS: {
  key: keyof CurvesValues;
  label: string;
  color: string;
}[] = [
  { key: 'master', label: 'Branco', color: '#FFFFFF' },
  { key: 'red', label: 'Vermelho', color: '#FF453A' },
  { key: 'green', label: 'Verde', color: '#32D74B' },
  { key: 'blue', label: 'Azul', color: '#0A84FF' },
];

export const COLOR_WHEEL_TABS: {
  key: ColorWheelKey;
  label: string;
}[] = [
  { key: 'shadows', label: 'Sombras' },
  { key: 'midtones', label: 'Tons médios' },
  { key: 'highlights', label: 'Destaques' },
  { key: 'global', label: 'Global' },
];

export interface AdjustToolMeta {
  key: AdjustToolKey;
  label: string;
  min?: number;
  max?: number;
  defaultValue?: number;
  category: 'light' | 'color' | 'detail' | 'advanced';
}

export const ADJUST_TOOLS: AdjustToolMeta[] = [
  { key: 'brightness', label: 'Brilho', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'contrast', label: 'Contraste', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'saturation', label: 'Saturação', min: -50, max: 50, defaultValue: 0, category: 'color' },
  { key: 'brilliance', label: 'Luminosidade', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'exposure', label: 'Exposição', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'sharpen', label: 'Nitidez', min: 0, max: 100, defaultValue: 0, category: 'detail' },
  { key: 'clarity', label: 'Clareza', min: 0, max: 100, defaultValue: 0, category: 'detail' },
  { key: 'hsl', label: 'HSL', category: 'advanced' },
  { key: 'curves', label: 'Gráficos', category: 'advanced' },
  { key: 'colorWheels', label: 'Roda de cores', category: 'advanced' },
  { key: 'highlights', label: 'Destaque', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'shadows', label: 'Sombra', min: -50, max: 50, defaultValue: 0, category: 'light' },
  { key: 'temp', label: 'Temperatura', min: -50, max: 50, defaultValue: 0, category: 'color' },
  { key: 'tint', label: 'Matiz', min: -50, max: 50, defaultValue: 0, category: 'color' },
  { key: 'fade', label: 'Esmaecer', min: 0, max: 100, defaultValue: 0, category: 'light' },
  { key: 'vignette', label: 'Vinheta', min: -50, max: 50, defaultValue: 0, category: 'detail' },
  { key: 'grain', label: 'Granulação', min: 0, max: 100, defaultValue: 0, category: 'detail' },
  { key: 'aberration', label: 'Aberração', min: 0, max: 100, defaultValue: 0, category: 'detail' },
];

export const SCALAR_ADJUSTMENT_KEYS: ScalarAdjustmentKey[] = [
  'brightness',
  'contrast',
  'saturation',
  'brilliance',
  'exposure',
  'sharpen',
  'clarity',
  'highlights',
  'shadows',
  'temp',
  'tint',
  'fade',
  'vignette',
  'grain',
  'aberration',
];

export function createDefaultHsl(): Record<HslChannelKey, HslChannelValues> {
  return {
    red: { hue: 0, saturation: 0, luminance: 0 },
    orange: { hue: 0, saturation: 0, luminance: 0 },
    yellow: { hue: 0, saturation: 0, luminance: 0 },
    green: { hue: 0, saturation: 0, luminance: 0 },
    cyan: { hue: 0, saturation: 0, luminance: 0 },
    blue: { hue: 0, saturation: 0, luminance: 0 },
    purple: { hue: 0, saturation: 0, luminance: 0 },
    magenta: { hue: 0, saturation: 0, luminance: 0 },
  };
}

export function createDefaultCurves(): CurvesValues {
  return {
    master: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    red: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    green: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
    blue: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  };
}

export function createDefaultColorWheels() {
  return {
    shadows: { x: 0, y: 0, luma: 0 },
    midtones: { x: 0, y: 0, luma: 0 },
    highlights: { x: 0, y: 0, luma: 0 },
    global: { x: 0, y: 0, luma: 0 },
  };
}

export function createDefaultAdjustments(): ClipAdjustments {
  return {
    brightness: 0,
    contrast: 0,
    saturation: 0,
    brilliance: 0,
    exposure: 0,
    highlights: 0,
    shadows: 0,
    temp: 0,
    tint: 0,
    fade: 0,
    sharpen: 0,
    clarity: 0,
    vignette: 0,
    grain: 0,
    aberration: 0,
    hsl: createDefaultHsl(),
    curves: createDefaultCurves(),
    colorWheels: createDefaultColorWheels(),
  };
}

export function cloneAdjustments(adj: ClipAdjustments): ClipAdjustments {
  return structuredClone(adj);
}

export function isCurvesModified(curves: CurvesValues): boolean {
  const keys: (keyof CurvesValues)[] = ['master', 'red', 'green', 'blue'];
  return keys.some((k) => {
    const pts = curves[k];
    if (pts.length !== 2) return true;
    return (
      Math.abs(pts[0].x) > 0.002 ||
      Math.abs(pts[0].y) > 0.002 ||
      Math.abs(pts[1].x - 1) > 0.002 ||
      Math.abs(pts[1].y - 1) > 0.002
    );
  });
}

export function isHslModified(hsl: Record<HslChannelKey, HslChannelValues>): boolean {
  return HSL_CHANNELS.some(({ key }) => {
    const c = hsl[key];
    return c.hue !== 0 || c.saturation !== 0 || c.luminance !== 0;
  });
}

export function isColorWheelsModified(cw: ClipAdjustments['colorWheels']): boolean {
  return COLOR_WHEEL_TABS.some(({ key }) => {
    const w = cw[key];
    return Math.abs(w.x) > 0.01 || Math.abs(w.y) > 0.01 || w.luma !== 0;
  });
}

export function isAdjustmentModified(adj: ClipAdjustments, key: AdjustToolKey): boolean {
  if (key === 'hsl') return isHslModified(adj.hsl);
  if (key === 'curves') return isCurvesModified(adj.curves);
  if (key === 'colorWheels') return isColorWheelsModified(adj.colorWheels);
  return adj[key] !== 0;
}

export function hasAnyAdjustment(adj: ClipAdjustments): boolean {
  return ADJUST_TOOLS.some((t) => isAdjustmentModified(adj, t.key));
}

export interface LookPreset {
  id: string;
  name: string;
  swatch: string;
  patch: Partial<Omit<ClipAdjustments, 'hsl' | 'curves' | 'colorWheels'>> & {
    curves?: Partial<CurvesValues>;
  };
}

export const LOOK_PRESETS: LookPreset[] = [
  {
    id: 'original',
    name: 'Original',
    swatch: 'linear-gradient(135deg, #2b2b30, #111114)',
    patch: {},
  },
  {
    id: 'cinema',
    name: 'Cinema',
    swatch: 'linear-gradient(135deg, #1b3b4b, #d98245)',
    patch: {
      contrast: 16,
      saturation: -6,
      highlights: -14,
      shadows: 10,
      temp: -8,
      fade: 12,
      vignette: -18,
      clarity: 15,
    },
  },
  {
    id: 'vibrante',
    name: 'Vibrante',
    swatch: 'linear-gradient(135deg, #00E5DF, #FF4D6D)',
    patch: {
      brilliance: 14,
      contrast: 10,
      saturation: 26,
      clarity: 18,
      sharpen: 16,
    },
  },
  {
    id: 'quente',
    name: 'Ouro Quente',
    swatch: 'linear-gradient(135deg, #f59e0b, #b45309)',
    patch: {
      temp: 22,
      tint: 6,
      brilliance: 10,
      highlights: -8,
      saturation: 10,
    },
  },
  {
    id: 'frio',
    name: 'Ártico',
    swatch: 'linear-gradient(135deg, #38bdf8, #1e3a8a)',
    patch: {
      temp: -24,
      tint: -4,
      contrast: 12,
      clarity: 12,
    },
  },
  {
    id: 'matte',
    name: 'Filme Matte',
    swatch: 'linear-gradient(135deg, #52525b, #a1a1aa)',
    patch: {
      fade: 28,
      contrast: -6,
      saturation: -12,
      grain: 22,
      highlights: -16,
    },
  },
  {
    id: 'pb',
    name: 'P&B Puro',
    swatch: 'linear-gradient(135deg, #ffffff, #18181b)',
    patch: {
      saturation: -50,
      contrast: 22,
      clarity: 24,
      grain: 14,
      vignette: -14,
    },
  },
  {
    id: 'retrato',
    name: 'Retrato Suave',
    swatch: 'linear-gradient(135deg, #fda4af, #fed7aa)',
    patch: {
      brightness: 6,
      brilliance: 16,
      shadows: 14,
      highlights: -10,
      temp: 8,
      sharpen: 10,
    },
  },
];

export const ANIMATION_IN_OPTIONS: { id: AnimationInType; label: string; tag?: string }[] = [
  { id: 'none', label: 'Nenhum' },
  { id: 'fade', label: 'Fade In' },
  { id: 'zoom-in', label: 'Aproximar' },
  { id: 'zoom-out', label: 'Afastar' },
  { id: 'slide-left', label: 'Deslizar Esq.' },
  { id: 'slide-right', label: 'Deslizar Dir.' },
  { id: 'slide-up', label: 'Subir' },
  { id: 'slide-down', label: 'Descer' },
  { id: 'blur', label: 'Desfoque' },
  { id: 'flash-black', label: 'Flash Preto' },
  { id: 'flash-white', label: 'Flash Branco' },
];

export const ANIMATION_OUT_OPTIONS: { id: AnimationOutType; label: string; tag?: string }[] = [
  { id: 'none', label: 'Nenhum' },
  { id: 'fade', label: 'Fade Out' },
  { id: 'zoom-in', label: 'Aproximar' },
  { id: 'zoom-out', label: 'Afastar' },
  { id: 'slide-left', label: 'Deslizar Esq.' },
  { id: 'slide-right', label: 'Deslizar Dir.' },
  { id: 'slide-up', label: 'Subir' },
  { id: 'slide-down', label: 'Descer' },
  { id: 'blur', label: 'Desfoque' },
  { id: 'flash-black', label: 'Flash Preto' },
  { id: 'flash-white', label: 'Flash Branco' },
];

export const EFFECT_PRESET_LABELS: Record<EffectPresetId, string> = {
  none: 'Ajuste de Cor',
  'cinema-glow': 'Brilho Cinema',
  'retro-vhs': 'VHS Retrô',
  'rgb-glitch': 'Glitch RGB',
  'blur-dream': 'Sonho Blur',
  'noir-grain': 'Noir Filme',
};
