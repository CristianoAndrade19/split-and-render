import { HSL_CHANNELS, isCurvesModified } from '../../constants/adjustments';
import type {
  BlendModeType,
  CanvasBackground,
  ClipAdjustments,
  ClipCrop,
  EffectPresetId,
  FrameInterpolationMode,
  MaskConfig,
  MaskShapeType,
  TransitionType,
} from '../../types/editor';
import { buildCurvesRgbaLut } from '../math/curvesLut';
import { getPreviewSourceBounds } from '../playback/previewRouting';
import { AdaptivePreviewQuality, PreviewFramePacer, PreviewTextureUploadCache, PreviewTimingSamples } from '../playback/previewPerformance';
import {
  encodeEffectPresetsBitmask,
  type AnimationPose,
  type KeyframeTransformState,
} from '../math/timelineOps';
import {
  FULLSCREEN_VERTEX_SHADER,
  OVERLAY_FRAGMENT_SHADER,
  PASS1_FRAGMENT_SHADER,
  PASS1_VERTEX_SHADER,
  PASS2_FRAGMENT_SHADER,
  TRANSITION_FRAGMENT_SHADER,
} from './shaders';

function detectWebKitOrIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Android|Edg/i.test(ua);
  return isIOS || isSafari;
}

export const LIVE_PREVIEW_MAX_SHORT = 480;
export const LIVE_PREVIEW_MAX_LONG = 854;

/**
 * Computes crisp even pixel dimensions capped strictly to 480p (short side <= 480, long side <= 854)
 * for smooth live playback on mobile & desktop without wasting GPU fillrate.
 */
export function computePreview480pDimensions(
  aspect: number,
  maxPixelW?: number,
  maxPixelH?: number,
): { width: number; height: number } {
  const safeAspect = Math.max(0.25, Math.min(4.0, aspect || 9 / 16));
  let w: number;
  let h: number;

  if (safeAspect >= 1) {
    h = LIVE_PREVIEW_MAX_SHORT;
    w = h * safeAspect;
    if (w > LIVE_PREVIEW_MAX_LONG) {
      w = LIVE_PREVIEW_MAX_LONG;
      h = w / safeAspect;
    }
  } else {
    w = LIVE_PREVIEW_MAX_SHORT;
    h = w / safeAspect;
    if (h > LIVE_PREVIEW_MAX_LONG) {
      h = LIVE_PREVIEW_MAX_LONG;
      w = h * safeAspect;
    }
  }

  // Also avoid supersampling past the actual screen pixel size if smaller than 480p
  if (maxPixelW && maxPixelH && maxPixelW > 0 && maxPixelH > 0) {
    const downScale = Math.min(1, maxPixelW / w, maxPixelH / h);
    w *= downScale;
    h *= downScale;
  }

  return {
    width: Math.max(2, Math.round(w / 2) * 2),
    height: Math.max(2, Math.round(h / 2) * 2),
  };
}

/**
 * Scales source frame dimensions down to target short/long bounds (480p live preview, 1080p export).
 */
export function scaleSourceToBounds(
  sourceWidth: number,
  sourceHeight: number,
  maxShort: number,
  maxLong: number,
): { width: number; height: number } {
  const sw = Math.max(2, sourceWidth);
  const sh = Math.max(2, sourceHeight);
  const shortSide = Math.min(sw, sh);
  const longSide = Math.max(sw, sh);
  const scale = Math.min(1, maxShort / shortSide, maxLong / longSide);
  return {
    width: Math.max(2, Math.round((sw * scale) / 2) * 2),
    height: Math.max(2, Math.round((sh * scale) / 2) * 2),
  };
}

/**
 * Ultra-fast zero-allocation check: does Pass 1 need to run color grading / curves / HSL / wheels / mask?
 * When false, Pass 1 takes a single-texture-lookup fast-path (~5x faster on mobile GPUs).
 */
export function hasPass1ColorWork(adj: ClipAdjustments, mask?: MaskConfig): boolean {
  if (mask && mask.type !== 'none') return true;
  if (
    adj.exposure !== 0 ||
    adj.brilliance !== 0 ||
    adj.brightness !== 0 ||
    adj.contrast !== 0 ||
    adj.highlights !== 0 ||
    adj.shadows !== 0 ||
    adj.temp !== 0 ||
    adj.tint !== 0 ||
    adj.saturation !== 0 ||
    adj.fade !== 0
  ) {
    return true;
  }
  const cw = adj.colorWheels;
  if (
    cw.shadows.x !== 0 ||
    cw.shadows.y !== 0 ||
    cw.shadows.luma !== 0 ||
    cw.midtones.x !== 0 ||
    cw.midtones.y !== 0 ||
    cw.midtones.luma !== 0 ||
    cw.highlights.x !== 0 ||
    cw.highlights.y !== 0 ||
    cw.highlights.luma !== 0 ||
    cw.global.x !== 0 ||
    cw.global.y !== 0 ||
    cw.global.luma !== 0
  ) {
    return true;
  }
  for (let i = 0; i < HSL_CHANNELS.length; i++) {
    const ch = adj.hsl[HSL_CHANNELS[i].key];
    if (ch.hue !== 0 || ch.saturation !== 0 || ch.luminance !== 0) return true;
  }
  return isCurvesModified(adj.curves);
}

function hexToRgbNorm(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 6) {
    const n = parseInt(clean, 16);
    if (!Number.isNaN(n)) {
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
  }
  return [0, 0, 0];
}

export interface RenderFrameParams {
  source: TexImageSource;
  sourceFrameId?: number | string;
  /** Keep an already cached transition frame at its existing preview resolution. */
  holdSourceFrame?: boolean;
  sourceNext?: TexImageSource | null;
  interpolationMode?: FrameInterpolationMode;
  interpolationAlpha?: number;
  sourceWidth: number;
  sourceHeight: number;
  sourceRotation?: 0 | 90 | 180 | 270;
  adjustments: ClipAdjustments;
  effectPreset?: EffectPresetId;
  effectPresets?: EffectPresetId[];
  mask?: MaskConfig;
  showMaskOverlay?: boolean;
  canvasBackground?: CanvasBackground;
  bgImageSource?: HTMLImageElement | null;
  bypassAdjustments?: boolean;
  rotation: 0 | 90 | 180 | 270;
  mirrorH: boolean;
  mirrorV?: boolean;
  scaleMode: 'fit' | 'fill';
  crop?: ClipCrop;
  keyframe?: KeyframeTransformState;
  pose: AnimationPose;
  timeSec: number;
}

export interface RenderOverlayParams {
  source: TexImageSource;
  sourceFrameId?: number | string;
  sourceWidth: number;
  sourceHeight: number;
  x: number;
  y: number;
  scale: number;
  rotationDeg: number;
  opacity: number;
  blendMode: BlendModeType;
  mask?: MaskConfig;
  adjustments?: ClipAdjustments;
}

interface TransitionSourceFrame {
  fbo: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
  params: RenderFrameParams | null;
}

function sameGradedSource(a: RenderFrameParams | null, b: RenderFrameParams): boolean {
  return Boolean(a && b.sourceFrameId !== undefined && !a.sourceNext && !b.sourceNext &&
    a.source === b.source && a.sourceFrameId === b.sourceFrameId &&
    a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight &&
    a.sourceRotation === b.sourceRotation && a.adjustments === b.adjustments && a.mask === b.mask &&
    a.showMaskOverlay === b.showMaskOverlay && a.bypassAdjustments === b.bypassAdjustments);
}

const MASK_TYPE_INDEX: Record<MaskShapeType, number> = {
  none: 0,
  linear: 1,
  radial: 2,
  rect: 3,
  split: 4,
};

const TRANSITION_INDEX: Record<TransitionType, number> = {
  none: 0,
  dissolve: 1,
  'zoom-in': 2,
  'zoom-out': 3,
  'slide-left': 4,
  'slide-right': 5,
  'slide-up': 6,
  'flash-black': 7,
  'flash-white': 8,
  glitch: 9,
  spin: 10,
};

const BLEND_MODE_INDEX: Record<BlendModeType, number> = {
  normal: 0,
  screen: 1,
  multiply: 2,
  overlay: 3,
  lighten: 4,
  darken: 5,
  'soft-light': 6,
};

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Falha ao alocar shader WebGL2.');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'Erro desconhecido';
    gl.deleteShader(shader);
    throw new Error(`Erro ao compilar shader GLSL: ${log}`);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  const program = gl.createProgram();
  if (!program) throw new Error('Falha ao criar WebGLProgram.');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'Erro de link';
    gl.deleteProgram(program);
    throw new Error(`Erro ao linkar shader WebGL2: ${log}`);
  }
  return program;
}

export class VideoRenderer {
  private gl: WebGL2RenderingContext;
  private canvas: HTMLCanvasElement;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;

  private pass1Program: WebGLProgram;
  private pass2Program: WebGLProgram;
  private transitionProgram: WebGLProgram;
  private overlayProgram: WebGLProgram;

  private videoTex: WebGLTexture;
  private videoTexNext: WebGLTexture;
  private curvesLutTex: WebGLTexture;
  private bgImageTex: WebGLTexture;
  private overlayTex: WebGLTexture;

  private fboPass1: WebGLFramebuffer;
  private texPass1: WebGLTexture;

  // Screen-sized ping-pong FBOs for transitions & multi-layer overlays
  private fboScreenA: WebGLFramebuffer;
  private texScreenA: WebGLTexture;
  private fboScreenB: WebGLFramebuffer;
  private texScreenB: WebGLTexture;
  private screenFboW = 0;
  private screenFboH = 0;

  private fboWidth = 0;
  private fboHeight = 0;
  private previewPass1Targets = new Map<string, { fbo: WebGLFramebuffer; texture: WebGLTexture }>();
  // Two preview-sized graded sources, independent of the shared upload texture.
  // A held transition partner no longer uploads/grades the same native frame
  // every tick, even while the other partner or an overlay uses videoTex.
  private transitionSourceFrames: [TransitionSourceFrame | null, TransitionSourceFrame | null] = [null, null];
  private lastCurvesRef: ClipAdjustments['curves'] | null = null;
  private lastCurvesModified = false;
  private lastCurvesSig = '';
  private lastBgImageRef: HTMLImageElement | null = null;

  private videoTexAllocW = 0;
  private videoTexAllocH = 0;
  private videoNextTexAllocW = 0;
  private videoNextTexAllocH = 0;
  private overlayTexAllocW = 0;
  private overlayTexAllocH = 0;

  private isExport: boolean;
  private isLivePlaying = false;
  private turboMode = false;
  private previewQuality = new AdaptivePreviewQuality();
  private previewWidth = 0;
  private previewHeight = 0;
  private previewFramePacer = new PreviewFramePacer();
  private uploadCache = new PreviewTextureUploadCache<WebGLTexture, TexImageSource>();
  private textureUploads = 0;
  private reusedUploads = 0;
  private reusedTransitionSources = 0;
  private timingSamples = new PreviewTimingSamples();
  private lastDiagnosticsAt = 0;
  private videoUploadMode: 'direct' | 'probe' | 'staging';
  private maxShortDim: number;
  private maxLongDim: number;
  private stagingCanvas: HTMLCanvasElement | null = null;
  private stagingCtx: CanvasRenderingContext2D | null = null;
  private probePixel = new Uint8Array(4);
  private nextWebKitProbeAt = Number.NEGATIVE_INFINITY;

  public setLivePlaying(playing: boolean) {
    if (this.isExport || this.isLivePlaying === playing) return;
    this.isLivePlaying = playing;
    if (!playing) this.clearTransitionSourceFrames();
    this.updatePreviewBounds();
  }

  public clearTransitionSourceFrames() {
    for (const entry of this.transitionSourceFrames) if (entry) entry.params = null;
  }

  public hasTransitionSourceFrame(slot: 0 | 1, params: RenderFrameParams): boolean {
    return !this.isExport && this.isLivePlaying &&
      sameGradedSource(this.transitionSourceFrames[slot]?.params ?? null, params);
  }

  public preparePausedSource(params: RenderFrameParams) {
    // Native preview normally does not draw to WebGL. Resolve Safari's upload
    // compatibility check while paused so the first transition need not do it.
    if (this.isExport || this.isLivePlaying || this.videoUploadMode !== 'probe' ||
      performance.now() < this.nextWebKitProbeAt) return;
    this.gradeClipSource(params);
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.gl.bindVertexArray(null);
  }

  public setTurboMode(enabled: boolean) {
    if (this.isExport || this.turboMode === enabled) return;
    this.turboMode = enabled;
    this.updatePreviewBounds();
  }

  public setPreviewSize(width: number, height: number) {
    if (this.isExport) return;
    this.previewWidth = width;
    this.previewHeight = height;
  }

  public shouldRenderPreview(now: number): boolean {
    return !this.isLivePlaying || this.previewFramePacer.shouldRender(now, this.previewQuality.minFrameIntervalMs);
  }

  public recordPreviewTiming(renderMs: number, frameGapMs: number, now: number) {
    if (this.isExport || !this.isLivePlaying) return;
    // Pace from draw start; adding CPU time to the interval would turn a 30fps
    // budget into 20fps whenever a draw itself took several milliseconds.
    this.previewFramePacer.recordDraw(renderMs, now);
    this.timingSamples.record(renderMs, frameGapMs);
    if (this.previewQuality.observe(renderMs, frameGapMs, now)) this.updatePreviewBounds();
    if (now - this.lastDiagnosticsAt >= 1000) {
      this.lastDiagnosticsAt = now;
      this.canvas.dataset.previewPerformance = JSON.stringify(this.getPreviewDiagnostics());
    }
  }

  public getPreviewDiagnostics() {
    return { qualityLevel: this.previewQuality.level, textureUploads: this.textureUploads,
      reusedUploads: this.reusedUploads, reusedTransitionSources: this.reusedTransitionSources,
      videoUploadMode: this.videoUploadMode, width: this.canvas.width, height: this.canvas.height,
      ...this.timingSamples.summary() };
  }

  private preparePreviewSurface() {
    if (this.isExport) return;
    if (!this.previewWidth || !this.previewHeight) {
      this.previewWidth = this.canvas.width;
      this.previewHeight = this.canvas.height;
    }
    const { width, height } = scaleSourceToBounds(
      this.previewWidth, this.previewHeight, this.maxShortDim, this.maxLongDim,
    );
    // Resize immediately before drawing, never after presenting a frame: resizing
    // clears the canvas. Text keeps its separate crisp 480p canvas.
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    const quality = String(this.previewQuality.level);
    if (this.canvas.dataset.previewQuality !== quality) this.canvas.dataset.previewQuality = quality;
  }

  private updatePreviewBounds() {
    const bounds = getPreviewSourceBounds(
      this.isLivePlaying,
      this.turboMode,
      detectWebKitOrIOS(),
      this.previewQuality.level,
    );
    this.maxShortDim = bounds.maxShort;
    this.maxLongDim = bounds.maxLong;
  }

  private p1Locs: Record<string, WebGLUniformLocation | null> = {};
  private p2Locs: Record<string, WebGLUniformLocation | null> = {};
  private trLocs: Record<string, WebGLUniformLocation | null> = {};
  private ovLocs: Record<string, WebGLUniformLocation | null> = {};

  constructor(canvas: HTMLCanvasElement, options?: { isExport?: boolean }) {
    this.canvas = canvas;
    this.isExport = Boolean(options?.isExport);
    // On iOS/WebKit, auto-probe zero-copy GPU texImage2D(video) once before ever falling back to slow CPU stagingCanvas!
    this.videoUploadMode = detectWebKitOrIOS() ? 'probe' : 'direct';
    // Preview starts at 480p; playback can lower internal resolution. Export
    // keeps its own full-resolution bounds regardless of the preview mode.
    this.maxShortDim = this.isExport ? 1080 : LIVE_PREVIEW_MAX_SHORT;
    this.maxLongDim = this.isExport ? 1920 : LIVE_PREVIEW_MAX_LONG;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: this.isExport,
    });
    if (!gl) {
      throw new Error('WebGL2 não suportado neste dispositivo/navegador.');
    }
    this.gl = gl;

    this.pass1Program = createProgram(gl, PASS1_VERTEX_SHADER, PASS1_FRAGMENT_SHADER);
    this.pass2Program = createProgram(gl, FULLSCREEN_VERTEX_SHADER, PASS2_FRAGMENT_SHADER);
    this.transitionProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, TRANSITION_FRAGMENT_SHADER);
    this.overlayProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER, OVERLAY_FRAGMENT_SHADER);

    const quadData = new Float32Array([
      -1, -1, 0, 0,
       1, -1, 1, 0,
      -1,  1, 0, 1,
       1,  1, 1, 1,
    ]);
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error('Falha ao criar geometria WebGL2.');
    this.vao = vao;
    this.vbo = vbo;

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, quadData, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);

    this.videoTex = this.createLinearTexture();
    this.videoTexNext = this.createLinearTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.videoTexNext);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]),
    );
    this.curvesLutTex = this.createLinearTexture();
    this.bgImageTex = this.createLinearTexture();
    this.overlayTex = this.createLinearTexture();
    this.texPass1 = this.createLinearTexture();
    this.texScreenA = this.createLinearTexture();
    this.texScreenB = this.createLinearTexture();

    this.fboPass1 = this.createFbo();
    this.fboScreenA = this.createFbo();
    this.fboScreenB = this.createFbo();

    this.cacheUniformLocations();
    this.initIdentityCurves();
  }

  private createFbo(): WebGLFramebuffer {
    const fbo = this.gl.createFramebuffer();
    if (!fbo) throw new Error('Falha ao criar Framebuffer WebGL2.');
    return fbo;
  }

  private createLinearTexture(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('Falha ao criar textura WebGL2.');
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private cacheUniformLocations() {
    const gl = this.gl;
    const p1Names = [
      'u_sourceRotation',
      'u_videoTex',
      'u_videoTexNext',
      'u_curvesLut',
      'u_interpMode',
      'u_interpAlpha',
      'u_srcTexelSize',
      'u_bypassAdjust',
      'u_hasCurves',
      'u_exposure',
      'u_brilliance',
      'u_brightness',
      'u_contrast',
      'u_highlights',
      'u_shadows',
      'u_temp',
      'u_tint',
      'u_saturation',
      'u_fade',
      'u_wheelShadows',
      'u_wheelMidtones',
      'u_wheelHighlights',
      'u_wheelGlobal',
      'u_maskType',
      'u_maskCenter',
      'u_maskSize',
      'u_maskAngle',
      'u_maskFeather',
      'u_maskInvert',
      'u_maskMode',
      'u_maskShowOverlay',
    ];
    for (const name of p1Names) {
      this.p1Locs[name] = gl.getUniformLocation(this.pass1Program, name);
    }
    for (let i = 0; i < 8; i++) {
      this.p1Locs[`u_hsl_${i}`] = gl.getUniformLocation(this.pass1Program, `u_hsl[${i}]`);
    }

    const p2Names = [
      'u_pass1Tex',
      'u_bgImageTex',
      'u_texelSize',
      'u_bypassAdjust',
      'u_videoAspect',
      'u_canvasAspect',
      'u_rotation',
      'u_mirrorH',
      'u_mirrorV',
      'u_scaleMode',
      'u_bgMode',
      'u_bgColor1',
      'u_bgColor2',
      'u_bgGradAngle',
      'u_bgBlur',
      'u_bgImageAspect',
      'u_cropRect',
      'u_fineRotRad',
      'u_kfZoom',
      'u_kfPan',
      'u_effectMask',
      'u_animScale',
      'u_animTranslate',
      'u_animOpacity',
      'u_animBlur',
      'u_flashColor',
      'u_flashAlpha',
      'u_sharpen',
      'u_clarity',
      'u_vignette',
      'u_grain',
      'u_aberration',
      'u_time',
    ];
    for (const name of p2Names) {
      this.p2Locs[name] = gl.getUniformLocation(this.pass2Program, name);
    }

    for (const name of ['u_texA', 'u_texB', 'u_transType', 'u_progress']) {
      this.trLocs[name] = gl.getUniformLocation(this.transitionProgram, name);
    }

    const ovNames = [
      'u_baseTex',
      'u_overlayTex',
      'u_canvasAspect',
      'u_overlayAspect',
      'u_ovCenter',
      'u_ovScale',
      'u_ovRotRad',
      'u_ovOpacity',
      'u_blendMode',
      'u_ovFlipY',
      'u_ovMaskType',
      'u_ovMaskCenter',
      'u_ovMaskSize',
      'u_ovMaskAngle',
      'u_ovMaskFeather',
      'u_ovMaskInvert',
    ];
    for (const name of ovNames) {
      this.ovLocs[name] = gl.getUniformLocation(this.overlayProgram, name);
    }
  }

  private initIdentityCurves() {
    const gl = this.gl;
    const identity = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      identity[i * 4 + 0] = i;
      identity[i * 4 + 1] = i;
      identity[i * 4 + 2] = i;
      identity[i * 4 + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.curvesLutTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, identity);
  }

  private ensurePass1FboSize(width: number, height: number) {
    if (this.fboWidth === width && this.fboHeight === height) return;
    const gl = this.gl;
    if (!this.isExport) {
      const key = `${width}x${height}`;
      const cached = this.previewPass1Targets.get(key);
      if (cached) {
        this.previewPass1Targets.delete(key);
        this.previewPass1Targets.set(key, cached);
        this.fboPass1 = cached.fbo;
        this.texPass1 = cached.texture;
        this.fboWidth = width;
        this.fboHeight = height;
        return;
      }
      // Different aspect ratios in transitions/PiP used to reallocate the same
      // framebuffer repeatedly. Retain at most three small preview targets.
      if (this.previewPass1Targets.size >= 3) {
        const oldestKey = this.previewPass1Targets.keys().next().value!;
        const recycled = this.previewPass1Targets.get(oldestKey)!;
        this.previewPass1Targets.delete(oldestKey);
        this.fboPass1 = recycled.fbo;
        this.texPass1 = recycled.texture;
      } else if (this.previewPass1Targets.size > 0) {
        this.fboPass1 = this.createFbo();
        this.texPass1 = this.createLinearTexture();
      }
      this.previewPass1Targets.set(key, { fbo: this.fboPass1, texture: this.texPass1 });
    }
    this.fboWidth = width;
    this.fboHeight = height;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texPass1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboPass1);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texPass1, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private ensureScreenFbosSize(width: number, height: number) {
    if (this.screenFboW === width && this.screenFboH === height) return;
    const gl = this.gl;
    this.screenFboW = width;
    this.screenFboH = height;

    gl.activeTexture(gl.TEXTURE0);
    for (const [fbo, tex] of [
      [this.fboScreenA, this.texScreenA],
      [this.fboScreenB, this.texScreenB],
    ] as const) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private uploadCurvesIfNeeded(adjustments: ClipAdjustments): boolean {
    if (adjustments.curves === this.lastCurvesRef) {
      return this.lastCurvesModified;
    }
    this.lastCurvesRef = adjustments.curves;
    const modified = isCurvesModified(adjustments.curves);
    this.lastCurvesModified = modified;
    if (!modified) return false;

    const sig = JSON.stringify(adjustments.curves);
    if (sig !== this.lastCurvesSig) {
      this.lastCurvesSig = sig;
      const rgba = buildCurvesRgbaLut(adjustments.curves);
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.curvesLutTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    }
    return true;
  }

  private ensureStagingCanvas(w: number, h: number): HTMLCanvasElement | null {
    if (!this.stagingCanvas) {
      this.stagingCanvas = document.createElement('canvas');
      this.stagingCtx = this.stagingCanvas.getContext('2d', { alpha: false });
    }
    if (!this.stagingCanvas || !this.stagingCtx) return null;
    if (this.stagingCanvas.width !== w || this.stagingCanvas.height !== h) {
      this.stagingCanvas.width = w;
      this.stagingCanvas.height = h;
    }
    return this.stagingCanvas;
  }

  private uploadTexSafe(
    textureUnit: number,
    tex: WebGLTexture,
    source: TexImageSource,
    w: number,
    h: number,
    slot: 'video' | 'videoNext' | 'overlay',
    frameId?: number | string,
  ) {
    const gl = this.gl;
    gl.activeTexture(textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const isVideoEl =
      typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
    const isVideoFrame =
      typeof VideoFrame !== 'undefined' && source instanceof VideoFrame;
    const isVideoSource = isVideoEl || isVideoFrame;
    const revision = frameId ?? (isVideoFrame ? source.timestamp
      : source instanceof HTMLImageElement ? source.currentSrc || source.src : undefined);
    if (this.uploadCache.matches(tex, source, revision, w, h, this.videoUploadMode)) {
      this.reusedUploads++;
      return;
    }
    const uploaded = () => {
      this.textureUploads++;
      this.uploadCache.record(tex, source, revision, w, h, this.videoUploadMode);
    };

    const allocW =
      slot === 'video'
        ? this.videoTexAllocW
        : slot === 'videoNext'
          ? this.videoNextTexAllocW
          : this.overlayTexAllocW;
    const allocH =
      slot === 'video'
        ? this.videoTexAllocH
        : slot === 'videoNext'
          ? this.videoNextTexAllocH
          : this.overlayTexAllocH;
    const setAlloc = (nw: number, nh: number) => {
      if (slot === 'video') {
        this.videoTexAllocW = nw;
        this.videoTexAllocH = nh;
      } else if (slot === 'videoNext') {
        this.videoNextTexAllocW = nw;
        this.videoNextTexAllocH = nh;
      } else {
        this.overlayTexAllocW = nw;
        this.overlayTexAllocH = nh;
      }
    };

    const uploadCanvasOrImage = (el: TexImageSource, elW: number, elH: number) => {
      if (allocW === elW && allocH === elH && elW > 0 && elH > 0) {
        try {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, el);
          return;
        } catch {
          // Fall through to full texImage2D allocation
        }
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el);
      setAlloc(elW, elH);
    };

    if (isVideoSource && this.videoUploadMode === 'staging') {
      // Fallback staging path (only used if WebKit fails direct zero-copy GPU upload):
      // Keep live staging ultra-light (<=320p) so even fallback stays smooth!
      const { width: sw, height: sh } = this.isExport
        ? { width: w, height: h }
        : scaleSourceToBounds(w, h, 320, 568);
      const stage = this.ensureStagingCanvas(sw, sh);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, stage.width, stage.height);
        uploadCanvasOrImage(stage, stage.width, stage.height);
        uploaded();
        return;
      }
    }

    if (isVideoSource) {
      // CRITICAL iOS WebKit / ANGLE-Metal optimization:
      // ALWAYS use texImage2D (NEVER texSubImage2D!) for HTMLVideoElement / VideoFrame so WebKit hits
      // its zero-copy CVMetalTextureCache / IOSurface GPU fast-path instead of 33MB 4K CPU readback!
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        setAlloc(0, 0);
        uploaded();
        return;
      } catch {
        this.videoUploadMode = 'staging';
        const { width: sw, height: sh } = this.isExport
          ? { width: w, height: h }
          : scaleSourceToBounds(w, h, 320, 568);
        const stage = this.ensureStagingCanvas(sw, sh);
        if (stage && this.stagingCtx) {
          this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, stage.width, stage.height);
          uploadCanvasOrImage(stage, stage.width, stage.height);
          uploaded();
        }
        return;
      }
    }

    const nativeW = source instanceof HTMLImageElement ? source.naturalWidth || w : w;
    const nativeH = source instanceof HTMLImageElement ? source.naturalHeight || h : h;

    try {
      uploadCanvasOrImage(source, nativeW, nativeH);
      uploaded();
    } catch {
      const stage = this.ensureStagingCanvas(w, h);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, w, h);
        uploadCanvasOrImage(stage, w, h);
        uploaded();
      }
    }
  }

  public clearBlack() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  private runPass1Grading(
    source: TexImageSource,
    sourceWidth: number,
    sourceHeight: number,
    sourceRotation: 0 | 90 | 180 | 270,
    adjustments: ClipAdjustments,
    opts?: {
      sourceNext?: TexImageSource | null;
      interpolationMode?: FrameInterpolationMode;
      interpolationAlpha?: number;
      mask?: MaskConfig;
      showMaskOverlay?: boolean;
      bypassAdjustments?: boolean;
      runWebKitProbe?: boolean;
      sourceFrameId?: number | string;
    },
    target?: TransitionSourceFrame,
  ): { fboW: number; fboH: number; displayW: number; displayH: number; texture: WebGLTexture } {
    const gl = this.gl;
    const swappedSrc = sourceRotation === 90 || sourceRotation === 270;
    const displayW = swappedSrc ? sourceHeight : sourceWidth;
    const displayH = swappedSrc ? sourceWidth : sourceHeight;

    const { width: fboW, height: fboH } = scaleSourceToBounds(
      displayW,
      displayH,
      this.maxShortDim,
      this.maxLongDim,
    );
    if (!target) this.ensurePass1FboSize(fboW, fboH);

    const rawUploadW = swappedSrc ? fboH : fboW;
    const rawUploadH = swappedSrc ? fboW : fboH;
    this.uploadTexSafe(gl.TEXTURE0, this.videoTex, source, rawUploadW, rawUploadH, 'video', opts?.sourceFrameId);

    const interpMode = opts?.interpolationMode ?? 'none';
    const interpAlpha = opts?.interpolationAlpha ?? 0;
    const activeInterp =
      interpMode !== 'none' &&
      Boolean(opts?.sourceNext) &&
      interpAlpha > 0.02 &&
      interpAlpha < 0.98;
    if (activeInterp && opts?.sourceNext) {
      this.uploadTexSafe(
        gl.TEXTURE3,
        this.videoTexNext,
        opts.sourceNext,
        rawUploadW,
        rawUploadH,
        'videoNext',
      );
    } else {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTexNext);
    }

    const mask = opts?.mask;
    const bypassAdjustments = opts?.bypassAdjustments ?? false;
    const skipPass1Grading = bypassAdjustments || !hasPass1ColorWork(adjustments, mask);

    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.fbo ?? this.fboPass1);
    gl.viewport(0, 0, fboW, fboH);
    gl.useProgram(this.pass1Program);

    const srcRotIdx =
      sourceRotation === 90 ? 1 : sourceRotation === 180 ? 2 : sourceRotation === 270 ? 3 : 0;
    gl.uniform1i(this.p1Locs.u_sourceRotation, srcRotIdx);
    gl.uniform1i(this.p1Locs.u_videoTex, 0);
    gl.uniform1i(this.p1Locs.u_videoTexNext, 3);
    gl.uniform1i(
      this.p1Locs.u_interpMode,
      activeInterp ? (interpMode === 'optical-flow' ? 2 : 1) : 0,
    );
    gl.uniform1f(this.p1Locs.u_interpAlpha, activeInterp ? interpAlpha : 0);
    gl.uniform2f(
      this.p1Locs.u_srcTexelSize,
      1 / Math.max(2, rawUploadW),
      1 / Math.max(2, rawUploadH),
    );
    gl.uniform1i(this.p1Locs.u_bypassAdjust, skipPass1Grading ? 1 : 0);

    if (!skipPass1Grading) {
      const hasCurves = this.uploadCurvesIfNeeded(adjustments);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.curvesLutTex);
      gl.uniform1i(this.p1Locs.u_curvesLut, 1);
      gl.uniform1i(this.p1Locs.u_hasCurves, hasCurves ? 1 : 0);

      gl.uniform1f(this.p1Locs.u_exposure, adjustments.exposure / 50);
      gl.uniform1f(this.p1Locs.u_brilliance, adjustments.brilliance / 50);
      gl.uniform1f(this.p1Locs.u_brightness, adjustments.brightness / 50);
      gl.uniform1f(this.p1Locs.u_contrast, adjustments.contrast / 50);
      gl.uniform1f(this.p1Locs.u_highlights, adjustments.highlights / 50);
      gl.uniform1f(this.p1Locs.u_shadows, adjustments.shadows / 50);
      gl.uniform1f(this.p1Locs.u_temp, adjustments.temp / 50);
      gl.uniform1f(this.p1Locs.u_tint, adjustments.tint / 50);
      gl.uniform1f(this.p1Locs.u_saturation, adjustments.saturation / 50);
      gl.uniform1f(this.p1Locs.u_fade, adjustments.fade / 100);

      for (let i = 0; i < HSL_CHANNELS.length; i++) {
        const ch = adjustments.hsl[HSL_CHANNELS[i].key];
        gl.uniform3f(
          this.p1Locs[`u_hsl_${i}`],
          ch.hue / 100,
          ch.saturation / 100,
          ch.luminance / 100,
        );
      }

      const cw = adjustments.colorWheels;
      gl.uniform3f(this.p1Locs.u_wheelShadows, cw.shadows.x, cw.shadows.y, cw.shadows.luma / 50);
      gl.uniform3f(this.p1Locs.u_wheelMidtones, cw.midtones.x, cw.midtones.y, cw.midtones.luma / 50);
      gl.uniform3f(
        this.p1Locs.u_wheelHighlights,
        cw.highlights.x,
        cw.highlights.y,
        cw.highlights.luma / 50,
      );
      gl.uniform3f(this.p1Locs.u_wheelGlobal, cw.global.x, cw.global.y, cw.global.luma / 50);

      const maskTypeIdx = mask ? MASK_TYPE_INDEX[mask.type] ?? 0 : 0;
      gl.uniform1i(this.p1Locs.u_maskType, maskTypeIdx);
      gl.uniform2f(this.p1Locs.u_maskCenter, mask?.x ?? 0.5, mask?.y ?? 0.5);
      gl.uniform2f(this.p1Locs.u_maskSize, mask?.width ?? 0.35, mask?.height ?? 0.35);
      gl.uniform1f(this.p1Locs.u_maskAngle, ((mask?.angleDeg ?? 0) * Math.PI) / 180);
      gl.uniform1f(this.p1Locs.u_maskFeather, (mask?.feather ?? 25) / 100);
      gl.uniform1i(this.p1Locs.u_maskInvert, mask?.invert ? 1 : 0);
      gl.uniform1i(this.p1Locs.u_maskMode, mask?.mode === 'cutout' ? 1 : 0);
      gl.uniform1i(this.p1Locs.u_maskShowOverlay, opts?.showMaskOverlay ? 1 : 0);
    }

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (opts?.runWebKitProbe && this.videoUploadMode === 'probe' &&
      (this.isExport || performance.now() >= this.nextWebKitProbeAt)) {
      const isVideoEl =
        typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
      const isVideoFrame =
        typeof VideoFrame !== 'undefined' && source instanceof VideoFrame;
      const isVideoSourceReady =
        isVideoFrame || (isVideoEl && source.readyState >= 2);
      if (isVideoSourceReady) {
        // A legitimately black pixel leaves the probe inconclusive. Do not
        // synchronously read back GPU + canvas pixels on every live frame.
        this.nextWebKitProbeAt = performance.now() + 500;
        gl.readPixels(fboW >> 1, fboH >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.probePixel);
        if (this.probePixel[0] + this.probePixel[1] + this.probePixel[2] > 2) {
          this.videoUploadMode = 'direct';
        } else {
          const stage = this.ensureStagingCanvas(16, 16);
          if (stage && this.stagingCtx) {
            try {
              this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, 16, 16);
              const sample = this.stagingCtx.getImageData(8, 8, 1, 1).data;
              if (sample[0] + sample[1] + sample[2] > 4) {
                this.videoUploadMode = 'staging';
                this.uploadTexSafe(gl.TEXTURE0, this.videoTex, source, rawUploadW, rawUploadH, 'video');
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
              }
            } catch {
              // ignore
            }
          }
        }
      }
    }

    return { fboW, fboH, displayW, displayH, texture: target?.texture ?? this.texPass1 };
  }

  private gradeClipSource(params: RenderFrameParams, transitionSlot?: 0 | 1) {
    const rotation = params.sourceRotation ?? 0;
    const swapped = rotation === 90 || rotation === 270;
    const displayW = swapped ? params.sourceHeight : params.sourceWidth;
    const displayH = swapped ? params.sourceWidth : params.sourceHeight;
    const { width, height } = scaleSourceToBounds(displayW, displayH, this.maxShortDim, this.maxLongDim);
    let target: TransitionSourceFrame | undefined;
    if (!this.isExport && this.isLivePlaying && transitionSlot !== undefined &&
      params.sourceFrameId !== undefined && !params.sourceNext) {
      let entry = this.transitionSourceFrames[transitionSlot];
      if (entry && sameGradedSource(entry.params, params) &&
        (params.holdSourceFrame || (entry.width === width && entry.height === height))) {
        this.reusedTransitionSources++;
        return { fboW: entry.width, fboH: entry.height, displayW, displayH, texture: entry.texture };
      }
      if (!entry) {
        entry = { fbo: this.createFbo(), texture: this.createLinearTexture(), width: 0, height: 0, params: null };
        this.transitionSourceFrames[transitionSlot] = entry;
      }
      if (entry.width !== width || entry.height !== height) {
        const gl = this.gl;
        // Allocate on the input unit that the next pass explicitly replaces.
        // Leaving the target on a LUT sampler can create framebuffer feedback.
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, entry.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, entry.fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, entry.texture, 0);
        entry.width = width;
        entry.height = height;
      }
      target = entry;
    }
    const result = this.runPass1Grading(
      params.source, params.sourceWidth, params.sourceHeight, rotation, params.adjustments,
      { ...params, runWebKitProbe: true }, target,
    );
    if (target) target.params = params;
    return result;
  }

  /**
   * Renders a single clip (Pass 1 + Pass 2) to either a target FBO or the default screen framebuffer.
   */
  private renderClipToTarget(params: RenderFrameParams, targetFbo: WebGLFramebuffer | null, transitionSlot?: 0 | 1) {
    const gl = this.gl;
    const {
      adjustments,
      effectPreset = 'none',
      effectPresets,
      canvasBackground,
      bgImageSource,
      bypassAdjustments = false,
      rotation,
      mirrorH,
      mirrorV = false,
      scaleMode,
      crop,
      keyframe,
      pose,
      timeSec,
    } = params;

    const { fboW, fboH, displayW, displayH, texture } = this.gradeClipSource(params, transitionSlot);

    // ---- PASS 2: Canvas Background, Crop, Rotation, Keyframe Zoom/Pan, Effects ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.pass2Program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(this.p2Locs.u_pass1Tex, 0);
    gl.uniform2f(this.p2Locs.u_texelSize, 1 / fboW, 1 / fboH);

    // Canvas Background uniforms
    let bgModeInt = 0;
    let c1: [number, number, number] = [0, 0, 0];
    let c2: [number, number, number] = [0, 0, 0];
    let bgImgAspect = 1;
    if (canvasBackground) {
      if (canvasBackground.mode === 'color') {
        bgModeInt = 0;
        c1 = hexToRgbNorm(canvasBackground.color);
      } else if (canvasBackground.mode === 'gradient') {
        bgModeInt = 1;
        c1 = hexToRgbNorm(canvasBackground.color);
        c2 = hexToRgbNorm(canvasBackground.gradientColor2);
      } else if (canvasBackground.mode === 'blur') {
        bgModeInt = 2;
      } else if (canvasBackground.mode === 'image' && bgImageSource && bgImageSource.complete && bgImageSource.naturalWidth > 0) {
        bgModeInt = 3;
        bgImgAspect = bgImageSource.naturalWidth / bgImageSource.naturalHeight;
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.bgImageTex);
        if (this.lastBgImageRef !== bgImageSource) {
          this.lastBgImageRef = bgImageSource;
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bgImageSource);
        }
      }
    }
    gl.uniform1i(this.p2Locs.u_bgImageTex, 2);
    gl.uniform1i(this.p2Locs.u_bgMode, bgModeInt);
    gl.uniform3f(this.p2Locs.u_bgColor1, c1[0], c1[1], c1[2]);
    gl.uniform3f(this.p2Locs.u_bgColor2, c2[0], c2[1], c2[2]);
    gl.uniform1f(
      this.p2Locs.u_bgGradAngle,
      ((canvasBackground?.gradientAngleDeg ?? 135) * Math.PI) / 180,
    );
    gl.uniform1f(this.p2Locs.u_bgBlur, (canvasBackground?.blurStrength ?? 65) / 100);
    gl.uniform1f(this.p2Locs.u_bgImageAspect, bgImgAspect);

    gl.uniform1i(this.p2Locs.u_bypassAdjust, bypassAdjustments ? 1 : 0);
    gl.uniform1f(this.p2Locs.u_videoAspect, displayW / displayH);
    gl.uniform1f(this.p2Locs.u_canvasAspect, this.canvas.width / this.canvas.height);
    const rotIdx = rotation === 90 ? 1 : rotation === 180 ? 2 : rotation === 270 ? 3 : 0;
    gl.uniform1i(this.p2Locs.u_rotation, rotIdx);
    gl.uniform1i(this.p2Locs.u_mirrorH, mirrorH ? 1 : 0);
    gl.uniform1i(this.p2Locs.u_mirrorV, mirrorV ? 1 : 0);
    gl.uniform1i(this.p2Locs.u_scaleMode, scaleMode === 'fill' ? 1 : 0);

    gl.uniform4f(
      this.p2Locs.u_cropRect,
      crop?.left ?? 0,
      crop?.top ?? 0,
      crop?.right ?? 0,
      crop?.bottom ?? 0,
    );
    const totalRotDeg = (crop?.fineRotationDeg ?? 0) + (keyframe?.rotationDeg ?? 0);
    gl.uniform1f(this.p2Locs.u_fineRotRad, (totalRotDeg * Math.PI) / 180);
    gl.uniform1f(this.p2Locs.u_kfZoom, keyframe?.zoom ?? 1);
    gl.uniform2f(this.p2Locs.u_kfPan, (keyframe?.panX ?? 0) * 0.5, (keyframe?.panY ?? 0) * 0.5);
    const activePresets =
      effectPresets && effectPresets.length > 0 ? effectPresets : [effectPreset];
    gl.uniform1i(this.p2Locs.u_effectMask, encodeEffectPresetsBitmask(activePresets));

    gl.uniform1f(this.p2Locs.u_animScale, pose.scale);
    gl.uniform2f(this.p2Locs.u_animTranslate, pose.translateX, pose.translateY);
    gl.uniform1f(this.p2Locs.u_animOpacity, pose.opacity);
    gl.uniform1f(this.p2Locs.u_animBlur, pose.blur);
    gl.uniform3f(
      this.p2Locs.u_flashColor,
      pose.flashColor[0],
      pose.flashColor[1],
      pose.flashColor[2],
    );
    gl.uniform1f(this.p2Locs.u_flashAlpha, pose.flashAlpha);

    gl.uniform1f(this.p2Locs.u_sharpen, adjustments.sharpen / 100);
    gl.uniform1f(this.p2Locs.u_clarity, adjustments.clarity / 100);
    gl.uniform1f(this.p2Locs.u_vignette, adjustments.vignette / 50);
    gl.uniform1f(this.p2Locs.u_grain, adjustments.grain / 100);
    gl.uniform1f(this.p2Locs.u_aberration, adjustments.aberration / 100);
    gl.uniform1f(this.p2Locs.u_time, timeSec);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Composites active PiP overlays onto the base texture in fboA, ending on the screen framebuffer.
   */
  private compositeOverlays(
    overlays: RenderOverlayParams[],
    initialBaseTex: WebGLTexture,
    startPingPongOnB: boolean,
  ) {
    const gl = this.gl;
    const validOverlays = overlays.filter(
      (o) => o.sourceWidth > 0 && o.sourceHeight > 0 && o.opacity > 0.005,
    );
    let currentBaseTex = initialBaseTex;
    let writeToB = startPingPongOnB;

    for (let i = 0; i < validOverlays.length; i++) {
      const ov = validOverlays[i];
      const isLast = i === validOverlays.length - 1;
      const targetFbo = isLast ? null : writeToB ? this.fboScreenB : this.fboScreenA;
      const nextBaseTex = writeToB ? this.texScreenB : this.texScreenA;

      const canUsePass1ForOv = Boolean(
        ov.adjustments &&
          hasPass1ColorWork(ov.adjustments) &&
          currentBaseTex !== this.texPass1,
      );

      let ovFlipY = 0;
      if (canUsePass1ForOv && ov.adjustments) {
        this.runPass1Grading(ov.source, ov.sourceWidth, ov.sourceHeight, 0, ov.adjustments, {
          sourceFrameId: ov.sourceFrameId,
        });
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.texPass1);
        ovFlipY = 1;
      } else {
        const { width: ow, height: oh } = scaleSourceToBounds(
          ov.sourceWidth,
          ov.sourceHeight,
          this.maxShortDim,
          this.maxLongDim,
        );
        this.uploadTexSafe(gl.TEXTURE1, this.overlayTex, ov.source, ow, oh, 'overlay', ov.sourceFrameId);
        ovFlipY = 0;
      }

      gl.useProgram(this.overlayProgram);
      gl.bindVertexArray(this.vao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currentBaseTex);
      gl.uniform1i(this.ovLocs.u_baseTex, 0);
      gl.uniform1i(this.ovLocs.u_overlayTex, 1);
      gl.uniform1i(this.ovLocs.u_ovFlipY, ovFlipY);

      gl.uniform1f(this.ovLocs.u_canvasAspect, this.canvas.width / this.canvas.height);
      gl.uniform1f(this.ovLocs.u_overlayAspect, ov.sourceWidth / ov.sourceHeight);
      gl.uniform2f(this.ovLocs.u_ovCenter, ov.x, ov.y);
      gl.uniform1f(this.ovLocs.u_ovScale, ov.scale);
      gl.uniform1f(this.ovLocs.u_ovRotRad, (ov.rotationDeg * Math.PI) / 180);
      gl.uniform1f(this.ovLocs.u_ovOpacity, ov.opacity);
      gl.uniform1i(this.ovLocs.u_blendMode, BLEND_MODE_INDEX[ov.blendMode] ?? 0);

      const m = ov.mask;
      gl.uniform1i(this.ovLocs.u_ovMaskType, m ? MASK_TYPE_INDEX[m.type] ?? 0 : 0);
      gl.uniform2f(this.ovLocs.u_ovMaskCenter, m?.x ?? 0.5, m?.y ?? 0.5);
      gl.uniform2f(this.ovLocs.u_ovMaskSize, m?.width ?? 0.4, m?.height ?? 0.4);
      gl.uniform1f(this.ovLocs.u_ovMaskAngle, ((m?.angleDeg ?? 0) * Math.PI) / 180);
      gl.uniform1f(this.ovLocs.u_ovMaskFeather, (m?.feather ?? 15) / 100);
      gl.uniform1i(this.ovLocs.u_ovMaskInvert, m?.invert ? 1 : 0);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      currentBaseTex = nextBaseTex;
      writeToB = !writeToB;
    }

    gl.bindVertexArray(null);
  }

  public renderFrame(params: RenderFrameParams, overlays: RenderOverlayParams[] = []) {
    this.clearTransitionSourceFrames();
    this.preparePreviewSurface();
    const gl = this.gl;
    if (
      params.sourceWidth <= 0 ||
      params.sourceHeight <= 0 ||
      this.canvas.width <= 0 ||
      this.canvas.height <= 0
    ) {
      this.clearBlack();
      return;
    }

    const activeOverlays = overlays.filter(
      (o) => o.sourceWidth > 0 && o.sourceHeight > 0 && o.opacity > 0.005,
    );

    if (activeOverlays.length === 0) {
      this.renderClipToTarget(params, null);
      gl.bindVertexArray(null);
      if (this.isExport) gl.flush();
      return;
    }

    this.ensureScreenFbosSize(this.canvas.width, this.canvas.height);
    this.renderClipToTarget(params, this.fboScreenA);
    this.compositeOverlays(activeOverlays, this.texScreenA, true);
    if (this.isExport) gl.flush();
  }

  /**
   * Renders a GPU transition between two fully-graded clips (outgoing A -> incoming B) + any active overlays!
   */
  public renderTransitionFrame(
    paramsA: RenderFrameParams,
    paramsB: RenderFrameParams,
    transitionType: TransitionType,
    progress: number,
    overlays: RenderOverlayParams[] = [],
  ) {
    this.preparePreviewSurface();
    const gl = this.gl;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) {
      this.clearBlack();
      return;
    }

    this.ensureScreenFbosSize(this.canvas.width, this.canvas.height);
    this.renderClipToTarget(paramsA, this.fboScreenA, 0);
    this.renderClipToTarget(paramsB, this.fboScreenB, 1);

    const activeOverlays = overlays.filter(
      (o) => o.sourceWidth > 0 && o.sourceHeight > 0 && o.opacity > 0.005,
    );

    // If overlays exist, write transition result into fboPass1 resized to screen? Even cleaner: draw transition to screen when no overlays, or copy to fboPass1 if overlays exist
    if (activeOverlays.length === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.transitionProgram);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.texScreenA);
      gl.uniform1i(this.trLocs.u_texA, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.texScreenB);
      gl.uniform1i(this.trLocs.u_texB, 1);
      gl.uniform1i(this.trLocs.u_transType, TRANSITION_INDEX[transitionType] ?? 1);
      gl.uniform1f(this.trLocs.u_progress, progress);
      gl.bindVertexArray(this.vao);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      if (this.isExport) gl.flush();
      return;
    }

    // With overlays: render transition into fboPass1 (sized to canvas), then composite overlays on top
    this.ensurePass1FboSize(this.canvas.width, this.canvas.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboPass1);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.transitionProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texScreenA);
    gl.uniform1i(this.trLocs.u_texA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texScreenB);
    gl.uniform1i(this.trLocs.u_texB, 1);
    gl.uniform1i(this.trLocs.u_transType, TRANSITION_INDEX[transitionType] ?? 1);
    gl.uniform1f(this.trLocs.u_progress, progress);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    this.compositeOverlays(activeOverlays, this.texPass1, false);
    if (this.isExport) gl.flush();
  }

  public dispose() {
    this.uploadCache.clear();
    const gl = this.gl;
    for (const entry of this.transitionSourceFrames) {
      if (!entry) continue;
      gl.deleteTexture(entry.texture);
      gl.deleteFramebuffer(entry.fbo);
    }
    this.transitionSourceFrames = [null, null];
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.vbo);
    gl.deleteTexture(this.videoTex);
    gl.deleteTexture(this.videoTexNext);
    gl.deleteTexture(this.curvesLutTex);
    gl.deleteTexture(this.bgImageTex);
    gl.deleteTexture(this.overlayTex);
    if (this.previewPass1Targets.size > 0) {
      for (const target of this.previewPass1Targets.values()) {
        gl.deleteTexture(target.texture);
        gl.deleteFramebuffer(target.fbo);
      }
      this.previewPass1Targets.clear();
    } else {
      gl.deleteTexture(this.texPass1);
      gl.deleteFramebuffer(this.fboPass1);
    }
    gl.deleteTexture(this.texScreenA);
    gl.deleteTexture(this.texScreenB);
    gl.deleteFramebuffer(this.fboScreenA);
    gl.deleteFramebuffer(this.fboScreenB);
    gl.deleteProgram(this.pass1Program);
    gl.deleteProgram(this.pass2Program);
    gl.deleteProgram(this.transitionProgram);
    gl.deleteProgram(this.overlayProgram);
  }
}
