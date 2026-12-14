import { vi } from 'vitest';

// Command/state harness only: this does not execute shaders or native decoding.
export function createMockWebGLCanvas() {
  let serial = 0;
  let vao: object | null = null;
  let program: object | null = null;
  let framebuffer: object | null = null;
  let textureUnit = 0;
  const textures = new Map<number, object | null>();
  const attachments = new Map<object, object>();
  const samplers = new Map<object, Map<string, number>>();
  const samplerNames = new Set(['u_videoTex', 'u_videoTexNext', 'u_curvesLut',
    'u_pass1Tex', 'u_bgImageTex', 'u_texA', 'u_texB', 'u_baseTex', 'u_overlayTex']);
  const texImage2D = vi.fn();
  const drawArrays = vi.fn(() => {
    if (!vao) throw new Error('A draw must bind the quad VAO, including a cached source');
    const target = framebuffer && attachments.get(framebuffer);
    if (target && program) {
      for (const [name, unit] of samplers.get(program) ?? []) {
        const textureEnum = (gl as unknown as Record<string, number>)[`TEXTURE${unit}`];
        if (textures.get(textureEnum) === target) throw new Error(`Framebuffer feedback through ${name}`);
      }
    }
  });
  const uniform1f = vi.fn();
  const methods: Record<string, unknown> = {
    texImage2D, drawArrays, uniform1f,
    bindVertexArray: vi.fn((value: object | null) => { vao = value; }),
    useProgram: vi.fn((value: object) => { program = value; }),
    activeTexture: vi.fn((value: number) => { textureUnit = value; }),
    bindTexture: vi.fn((_target, value: object | null) => { textures.set(textureUnit, value); }),
    bindFramebuffer: vi.fn((_target, value: object | null) => { framebuffer = value; }),
    framebufferTexture2D: vi.fn((_target, _attachment, _texTarget, texture: object) => {
      if (framebuffer) attachments.set(framebuffer, texture);
    }),
    uniform1i: vi.fn((name: string, unit: number) => {
      if (program && samplerNames.has(name)) samplers.get(program)?.set(name, unit);
    }),
    getShaderParameter: vi.fn(() => true), getProgramParameter: vi.fn(() => true),
    getUniformLocation: vi.fn((owner: object, name: string) => {
      if (!samplers.has(owner)) samplers.set(owner, new Map());
      if (samplerNames.has(name)) samplers.get(owner)!.set(name, 0);
      return name;
    }),
  };
  const gl = new Proxy(methods, {
    get(target, key: string) {
      if (!(key in target)) {
        target[key] = /^[A-Z_0-9]+$/.test(key) ? ++serial
          : key.startsWith('create') ? vi.fn(() => ({ id: ++serial })) : vi.fn();
      }
      return target[key];
    },
  }) as unknown as WebGL2RenderingContext;
  const canvas = { width: 1920, height: 1080, dataset: {}, getContext: () => gl } as unknown as HTMLCanvasElement;
  return { canvas, gl, texImage2D, drawArrays, uniform1f };
}
