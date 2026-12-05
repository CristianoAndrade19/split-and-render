import { HSL_CHANNELS, isCurvesModified } from '../../constants/adjustments';
import type {
  BlendModeType,
  CanvasBackground,
  ClipAdjustments,
  ClipCrop,
  EffectPresetId,
  MaskConfig,
  MaskShapeType,
  TransitionType,
} from '../../types/editor';
import { buildCurvesRgbaLut } from '../math/curvesLut';
import type { AnimationPose, KeyframeTransformState } from '../math/timelineOps';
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
  sourceWidth: number;
  sourceHeight: number;
  adjustments: ClipAdjustments;
  effectPreset?: EffectPresetId;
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
  sourceWidth: number;
  sourceHeight: number;
  x: number;
  y: number;
  scale: number;
  rotationDeg: number;
  opacity: number;
  blendMode: BlendModeType;
  mask?: MaskConfig;
}

const EFFECT_INDEX: Record<EffectPresetId, number> = {
  none: 0,
  'cinema-glow': 1,
  'retro-vhs': 2,
  'rgb-glitch': 3,
  'blur-dream': 4,
  'noir-grain': 5,
};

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
  private lastCurvesSig = '';
  private lastBgImageRef: HTMLImageElement | null = null;

  private useStagingCanvas: boolean;
  private maxFboDim: number;
  private stagingCanvas: HTMLCanvasElement | null = null;
  private stagingCtx: CanvasRenderingContext2D | null = null;

  private p1Locs: Record<string, WebGLUniformLocation | null> = {};
  private p2Locs: Record<string, WebGLUniformLocation | null> = {};
  private trLocs: Record<string, WebGLUniformLocation | null> = {};
  private ovLocs: Record<string, WebGLUniformLocation | null> = {};

  constructor(canvas: HTMLCanvasElement, options?: { isExport?: boolean }) {
    this.canvas = canvas;
    this.useStagingCanvas = detectWebKitOrIOS();
    this.maxFboDim = options?.isExport ? 1920 : this.useStagingCanvas ? 960 : 1280;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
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
      'u_videoTex',
      'u_curvesLut',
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
      'u_effectPreset',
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
    this.fboWidth = width;
    this.fboHeight = height;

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
    const modified = isCurvesModified(adjustments.curves);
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
  ) {
    const gl = this.gl;
    gl.activeTexture(textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const isVideoEl =
      typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;

    if (isVideoEl && this.useStagingCanvas) {
      const stage = this.ensureStagingCanvas(w, h);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source, 0, 0, w, h);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
        return;
      }
    }

    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch {
      const stage = this.ensureStagingCanvas(w, h);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, w, h);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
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

  /**
   * Renders a single clip (Pass 1 + Pass 2) to either a target FBO or the default screen framebuffer.
   */
  private renderClipToTarget(params: RenderFrameParams, targetFbo: WebGLFramebuffer | null) {
    const gl = this.gl;
    const {
      source,
      sourceWidth,
      sourceHeight,
      adjustments,
      effectPreset = 'none',
      mask,
      showMaskOverlay = false,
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

    const maxDim = Math.max(sourceWidth, sourceHeight);
    const fboScale = maxDim > this.maxFboDim ? this.maxFboDim / maxDim : 1;
    const fboW = Math.max(2, Math.round(sourceWidth * fboScale) & ~1);
    const fboH = Math.max(2, Math.round(sourceHeight * fboScale) & ~1);
    this.ensurePass1FboSize(fboW, fboH);

    this.uploadTexSafe(gl.TEXTURE0, this.videoTex, source, fboW, fboH);
    const hasCurves = !bypassAdjustments && this.uploadCurvesIfNeeded(adjustments);

    // ---- PASS 1: Color Grading + Lightroom Selective Mask ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboPass1);
    gl.viewport(0, 0, fboW, fboH);
    gl.useProgram(this.pass1Program);

    gl.uniform1i(this.p1Locs.u_videoTex, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curvesLutTex);
    gl.uniform1i(this.p1Locs.u_curvesLut, 1);

    gl.uniform1i(this.p1Locs.u_bypassAdjust, bypassAdjustments ? 1 : 0);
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
    gl.uniform1i(this.p1Locs.u_maskShowOverlay, showMaskOverlay ? 1 : 0);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // ---- PASS 2: Canvas Background, Crop, Rotation, Keyframe Zoom/Pan, Effects ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.pass2Program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texPass1);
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
    gl.uniform1f(this.p2Locs.u_videoAspect, sourceWidth / sourceHeight);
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
    gl.uniform1i(this.p2Locs.u_effectPreset, EFFECT_INDEX[effectPreset] ?? 0);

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
    let currentBaseTex = initialBaseTex;
    let writeToB = startPingPongOnB;

    gl.useProgram(this.overlayProgram);
    gl.bindVertexArray(this.vao);

    for (let i = 0; i < overlays.length; i++) {
      const ov = overlays[i];
      if (ov.sourceWidth <= 0 || ov.sourceHeight <= 0 || ov.opacity <= 0.005) continue;

      const isLast = i === overlays.length - 1;
      const targetFbo = isLast ? null : writeToB ? this.fboScreenB : this.fboScreenA;
      const nextBaseTex = writeToB ? this.texScreenB : this.texScreenA;

      const maxDim = Math.max(ov.sourceWidth, ov.sourceHeight);
      const ovScale = maxDim > this.maxFboDim ? this.maxFboDim / maxDim : 1;
      const ow = Math.max(2, Math.round(ov.sourceWidth * ovScale) & ~1);
      const oh = Math.max(2, Math.round(ov.sourceHeight * ovScale) & ~1);

      this.uploadTexSafe(gl.TEXTURE1, this.overlayTex, ov.source, ow, oh);

      gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currentBaseTex);
      gl.uniform1i(this.ovLocs.u_baseTex, 0);
      gl.uniform1i(this.ovLocs.u_overlayTex, 1);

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
      gl.flush();
      return;
    }

    this.ensureScreenFbosSize(this.canvas.width, this.canvas.height);
    this.renderClipToTarget(params, this.fboScreenA);
    this.compositeOverlays(activeOverlays, this.texScreenA, true);
    gl.flush();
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
    const gl = this.gl;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) {
      this.clearBlack();
      return;
    }

    this.ensureScreenFbosSize(this.canvas.width, this.canvas.height);
    this.renderClipToTarget(paramsA, this.fboScreenA);
    this.renderClipToTarget(paramsB, this.fboScreenB);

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
      gl.flush();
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
    gl.flush();
  }

  public dispose() {
    const gl = this.gl;
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.vbo);
    gl.deleteTexture(this.videoTex);
    gl.deleteTexture(this.curvesLutTex);
    gl.deleteTexture(this.bgImageTex);
    gl.deleteTexture(this.overlayTex);
    gl.deleteTexture(this.texPass1);
    gl.deleteTexture(this.texScreenA);
    gl.deleteTexture(this.texScreenB);
    gl.deleteFramebuffer(this.fboPass1);
    gl.deleteFramebuffer(this.fboScreenA);
    gl.deleteFramebuffer(this.fboScreenB);
    gl.deleteProgram(this.pass1Program);
    gl.deleteProgram(this.pass2Program);
    gl.deleteProgram(this.transitionProgram);
    gl.deleteProgram(this.overlayProgram);
  }
}
