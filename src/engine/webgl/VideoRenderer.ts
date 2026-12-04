import { HSL_CHANNELS, isCurvesModified } from '../../constants/adjustments';
import type { ClipAdjustments, ClipCrop, EffectPresetId } from '../../types/editor';
import { buildCurvesRgbaLut } from '../math/curvesLut';
import type { AnimationPose, KeyframeTransformState } from '../math/timelineOps';
import {
  FULLSCREEN_VERTEX_SHADER,
  PASS1_FRAGMENT_SHADER,
  PASS1_VERTEX_SHADER,
  PASS2_FRAGMENT_SHADER,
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

export interface RenderFrameParams {
  source: TexImageSource;
  sourceWidth: number;
  sourceHeight: number;
  adjustments: ClipAdjustments;
  effectPreset?: EffectPresetId;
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

const EFFECT_INDEX: Record<EffectPresetId, number> = {
  none: 0,
  'cinema-glow': 1,
  'retro-vhs': 2,
  'rgb-glitch': 3,
  'blur-dream': 4,
  'noir-grain': 5,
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

  private videoTex: WebGLTexture;
  private curvesLutTex: WebGLTexture;
  private fboPass1: WebGLFramebuffer;
  private texPass1: WebGLTexture;

  private fboWidth = 0;
  private fboHeight = 0;
  private lastCurvesSig = '';

  // Pre-allocated 2D staging canvas: fixes iOS Safari Metal/ANGLE silent black video textures (HEVC/HDR/MOV)
  private useStagingCanvas: boolean;
  private maxFboDim: number;
  private stagingCanvas: HTMLCanvasElement | null = null;
  private stagingCtx: CanvasRenderingContext2D | null = null;

  private p1Locs: Record<string, WebGLUniformLocation | null> = {};
  private p2Locs: Record<string, WebGLUniformLocation | null> = {};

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
    this.texPass1 = this.createLinearTexture();

    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('Falha ao criar Framebuffer WebGL2.');
    this.fboPass1 = fbo;

    this.cacheUniformLocations();
    this.initIdentityCurves();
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
    ];
    for (const name of p1Names) {
      this.p1Locs[name] = gl.getUniformLocation(this.pass1Program, name);
    }
    for (let i = 0; i < 8; i++) {
      this.p1Locs[`u_hsl_${i}`] = gl.getUniformLocation(this.pass1Program, `u_hsl[${i}]`);
    }

    const p2Names = [
      'u_pass1Tex',
      'u_texelSize',
      'u_bypassAdjust',
      'u_videoAspect',
      'u_canvasAspect',
      'u_rotation',
      'u_mirrorH',
      'u_mirrorV',
      'u_scaleMode',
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

  private uploadSourceTexture(source: TexImageSource, fboW: number, fboH: number) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    // Keep UNPACK_FLIP_Y_WEBGL false (Y flip is handled in PASS1_VERTEX_SHADER)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    const isVideoEl =
      typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;

    // On iOS / Safari, always blit video via 2D canvas first so Metal/HEVC/HDR CVPixelBuffers never upload black
    if (isVideoEl && this.useStagingCanvas) {
      const stage = this.ensureStagingCanvas(fboW, fboH);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source, 0, 0, fboW, fboH);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
        return;
      }
    }

    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch {
      const stage = this.ensureStagingCanvas(fboW, fboH);
      if (stage && this.stagingCtx) {
        this.stagingCtx.drawImage(source as CanvasImageSource, 0, 0, fboW, fboH);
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

  public renderFrame(params: RenderFrameParams) {
    const gl = this.gl;
    const {
      source,
      sourceWidth,
      sourceHeight,
      adjustments,
      effectPreset = 'none',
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

    if (sourceWidth <= 0 || sourceHeight <= 0 || this.canvas.width <= 0 || this.canvas.height <= 0) {
      this.clearBlack();
      return;
    }

    const maxDim = Math.max(sourceWidth, sourceHeight);
    const fboScale = maxDim > this.maxFboDim ? this.maxFboDim / maxDim : 1;
    const fboW = Math.max(2, Math.round(sourceWidth * fboScale) & ~1);
    const fboH = Math.max(2, Math.round(sourceHeight * fboScale) & ~1);
    this.ensurePass1FboSize(fboW, fboH);

    this.uploadSourceTexture(source, fboW, fboH);

    const hasCurves = !bypassAdjustments && this.uploadCurvesIfNeeded(adjustments);

    // ---- PASS 1: Color grading, Lighting, Curves, Color Wheels, HSL ----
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

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // ---- PASS 2: Crop, Rotation, Keyframe Zoom/Pan, Animations, Effects, Details ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.pass2Program);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texPass1);
    gl.uniform1i(this.p2Locs.u_pass1Tex, 0);
    gl.uniform2f(this.p2Locs.u_texelSize, 1 / fboW, 1 / fboH);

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
    gl.bindVertexArray(null);
    gl.flush();
  }

  public dispose() {
    const gl = this.gl;
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.vbo);
    gl.deleteTexture(this.videoTex);
    gl.deleteTexture(this.curvesLutTex);
    gl.deleteTexture(this.texPass1);
    gl.deleteFramebuffer(this.fboPass1);
    gl.deleteProgram(this.pass1Program);
    gl.deleteProgram(this.pass2Program);
  }
}
