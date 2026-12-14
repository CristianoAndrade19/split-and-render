import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAdjustments } from '../../constants/adjustments';
import { createDefaultMask } from '../math/timelineOps';
import { VideoRenderer, type RenderFrameParams } from '../webgl/VideoRenderer';
import { createMockWebGLCanvas } from './helpers/mockWebGL';

class VideoSource { readyState = 2; }

// Exercise the real renderer's command scheduling, resource lifetime and GL
// state. This mock does not measure a GPU, decode native video or test shaders.
function setup(isExport = false) {
  const { canvas, gl, texImage2D, drawArrays, uniform1f } = createMockWebGLCanvas();
  const renderer = new VideoRenderer(canvas, { isExport });
  renderer.setLivePlaying(true);
  const source = (): RenderFrameParams => ({
    source: new VideoSource() as unknown as HTMLVideoElement, sourceFrameId: 1,
    sourceWidth: 3840, sourceHeight: 2160, adjustments: createDefaultAdjustments(),
    mask: createDefaultMask(), rotation: 0, mirrorH: false, scaleMode: 'fit', timeSec: 0,
    pose: { opacity: 1, scale: 1, translateX: 0, translateY: 0, blur: 0,
      flashColor: [0, 0, 0], flashAlpha: 0, audioGain: 1 },
  });
  const a = source();
  const b = source();
  const uploads = (src: TexImageSource) => texImage2D.mock.calls.filter((call) => call.at(-1) === src).length;
  const render = (out = a, incoming = b) => renderer.renderTransitionFrame(out, incoming, 'glitch', 0.5);
  return { renderer, gl, a, b, uploads, render, texImage2D, drawArrays, uniform1f };
}

beforeEach(() => {
  vi.stubGlobal('HTMLVideoElement', VideoSource);
  vi.stubGlobal('HTMLImageElement', class {});
  vi.stubGlobal('navigator', { userAgent: 'Chrome', platform: 'Win32', maxTouchPoints: 0 });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('live transition source rendering', () => {
  it('prepares Safari video upload offscreen while paused, before the first live transition', () => {
    vi.stubGlobal('navigator', { userAgent: 'iPhone Safari', platform: 'iPhone', maxTouchPoints: 1 });
    const { renderer, gl, a, b, render, drawArrays } = setup();
    vi.mocked(gl.readPixels).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as Uint8Array).set([80, 80, 80, 255]);
    });
    renderer.setLivePlaying(false);
    renderer.preparePausedSource(a);
    expect(gl.readPixels).toHaveBeenCalledOnce();
    expect(drawArrays).toHaveBeenCalledOnce(); // Grade into an offscreen FBO only.
    renderer.setLivePlaying(true);
    renderer.preparePausedSource(b);
    expect(drawArrays).toHaveBeenCalledOnce();
    render();
    expect(gl.readPixels).toHaveBeenCalledOnce();
    expect(renderer.getPreviewDiagnostics().videoUploadMode).toBe('direct');
    renderer.dispose();
  });

  it('does not read pixels on every dark Safari frame and still detects a broken direct upload later', () => {
    vi.stubGlobal('navigator', { userAgent: 'iPhone Safari', platform: 'iPhone', maxTouchPoints: 1 });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const getImageData = vi.fn(() => ({ data: new Uint8Array([0, 0, 0, 255]) }));
    const stage = { width: 16, height: 16, getContext: () => ({ drawImage: vi.fn(), getImageData }) };
    vi.stubGlobal('document', { createElement: () => stage });
    const { renderer, gl, a, texImage2D } = setup();
    for (let i = 0; i < 30; i++) {
      now = i * 16;
      renderer.renderFrame({ ...a, sourceFrameId: i });
    }
    expect(gl.readPixels).toHaveBeenCalledOnce();
    now = 600;
    getImageData.mockReturnValue({ data: new Uint8Array([80, 80, 80, 255]) });
    renderer.renderFrame({ ...a, sourceFrameId: 30 });
    expect(gl.readPixels).toHaveBeenCalledTimes(2);
    expect(texImage2D.mock.calls.some((call) => call.at(-1) === stage)).toBe(true);
    now = 1200;
    renderer.renderFrame({ ...a, sourceFrameId: 31 });
    expect(gl.readPixels).toHaveBeenCalledTimes(2);
    renderer.dispose();
  });

  it('uploads a held partner once while the other video advances, then reverses roles at the cut', () => {
    const { renderer, render, a, b, uploads, drawArrays } = setup();
    for (let i = 1; i <= 30; i++) render({ ...a, sourceFrameId: i });
    expect(uploads(a.source)).toBe(30);
    expect(uploads(b.source)).toBe(1);
    for (let i = 2; i <= 31; i++) render({ ...a, sourceFrameId: 30, holdSourceFrame: true }, { ...b, sourceFrameId: i });
    expect(uploads(a.source)).toBe(30);
    expect(uploads(b.source)).toBe(31);
    expect(drawArrays).toHaveBeenCalledTimes(241); // 61 grades + 60 * (2 compositions + transition)
    expect(renderer.getPreviewDiagnostics().reusedTransitionSources).toBe(59);
    renderer.dispose();
  });

  it('keeps effects and transforms animated when both decoded frames are unchanged', () => {
    const { renderer, render, a, drawArrays, uniform1f } = setup();
    render();
    drawArrays.mockClear();
    uniform1f.mockClear();
    render({ ...a, timeSec: 0.75, keyframe: { zoom: 1.5, panX: 0, panY: 0, rotationDeg: 0 } });
    expect(drawArrays).toHaveBeenCalledTimes(3);
    expect(uniform1f).toHaveBeenCalledWith('u_time', 0.75);
    expect(uniform1f).toHaveBeenCalledWith('u_kfZoom', 1.5);
    renderer.dispose();
  });

  it('retains the held source through a preview resolution change without reading the native video again', () => {
    const { renderer, render, a, b, uploads } = setup();
    render();
    renderer.setTurboMode(true);
    render({ ...a, holdSourceFrame: true }, { ...b, sourceFrameId: 2 });
    expect(uploads(a.source)).toBe(1);
    expect(uploads(b.source)).toBe(2);
    renderer.dispose();
  });

  it('does not sample a framebuffer attachment when quality changes after a graded transition', () => {
    const { renderer, render, a, b } = setup();
    renderer.renderFrame({ ...a, adjustments: { ...a.adjustments, exposure: 20 } }, [{
      source: b.source, sourceFrameId: 1, sourceWidth: 3840, sourceHeight: 2160,
      x: 0.5, y: 0.5, scale: 0.4, rotationDeg: 0, opacity: 0.5, blendMode: 'normal',
    }]);
    render(a, { ...b, adjustments: { ...b.adjustments, exposure: 20 } });
    renderer.setTurboMode(true);
    expect(() => render({ ...a, sourceFrameId: 2 }, { ...b, sourceFrameId: 2 })).not.toThrow();
    renderer.dispose();
  });

  it.each(['grade', 'mask', 'rotation', 'source', 'frame', 'overlay', 'bypass'])(
    'invalidates the held source on a %s change', (change) => {
      const { renderer, render, a, drawArrays } = setup();
      render();
      const edited = { ...a, holdSourceFrame: true };
      if (change === 'grade') edited.adjustments = { ...a.adjustments, exposure: 20 };
      if (change === 'mask') edited.mask = { ...a.mask!, type: 'radial' };
      if (change === 'rotation') edited.sourceRotation = 90;
      if (change === 'source') edited.source = new VideoSource() as unknown as HTMLVideoElement;
      if (change === 'frame') edited.sourceFrameId = 2;
      if (change === 'overlay') edited.showMaskOverlay = true;
      if (change === 'bypass') edited.bypassAdjustments = true;
      expect(renderer.hasTransitionSourceFrame(0, edited)).toBe(false);
      drawArrays.mockClear();
      render(edited);
      expect(drawArrays).toHaveBeenCalledTimes(4);
      renderer.dispose();
    },
  );

  it.each(['pause', 'seek', 'single frame'])('drops held frames on %s and does not reuse stale GPU content', (action) => {
    const { renderer, render, a, uploads } = setup();
    render();
    expect(renderer.hasTransitionSourceFrame(0, a)).toBe(true);
    if (action === 'pause') renderer.setLivePlaying(false);
    if (action === 'seek') renderer.clearTransitionSourceFrames();
    if (action === 'single frame') renderer.renderFrame(a);
    expect(renderer.hasTransitionSourceFrame(0, a)).toBe(false);
    renderer.setLivePlaying(true);
    render();
    expect(uploads(a.source)).toBe(2);
    renderer.dispose();
  });

  it('keeps only two small source targets across many cuts and frees every texture/framebuffer', () => {
    const { renderer, render, a, b, gl, texImage2D } = setup();
    render();
    const textures = vi.mocked(gl.createTexture).mock.calls.length;
    const fbos = vi.mocked(gl.createFramebuffer).mock.calls.length;
    for (let i = 1; i < 100; i++) {
      render({ ...a, sourceFrameId: i }, { ...b, sourceFrameId: i });
      renderer.clearTransitionSourceFrames();
    }
    expect(gl.createTexture).toHaveBeenCalledTimes(textures);
    expect(gl.createFramebuffer).toHaveBeenCalledTimes(fbos);
    const allocations = texImage2D.mock.calls.filter((call) => call.length === 9 && call[8] === null);
    expect(allocations).toHaveLength(4); // Two composition targets and two graded sources.
    for (const call of allocations) expect(Math.max(call[3], call[4])).toBeLessThanOrEqual(854);
    renderer.dispose();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(textures);
    expect(gl.deleteFramebuffer).toHaveBeenCalledTimes(fbos);
  });

  it('renders every export source at export resolution even with preview hold hints', () => {
    const { renderer, render, a, b, uploads, texImage2D } = setup(true);
    render();
    render({ ...a, holdSourceFrame: true }, b);
    expect(uploads(a.source)).toBe(2);
    expect(uploads(b.source)).toBe(2);
    expect(renderer.hasTransitionSourceFrame(0, a)).toBe(false);
    expect(texImage2D.mock.calls.some((call) => call[3] === 1920 && call[4] === 1080)).toBe(true);
    renderer.dispose();
  });
});
