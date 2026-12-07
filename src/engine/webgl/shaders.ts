export const PASS1_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;

uniform int u_sourceRotation; // 0=0, 1=90 CW, 2=180, 3=270 CW (tkhd orientation for VideoDecoder)

out vec2 v_uv;
out vec2 v_maskUv;

void main() {
  // Flip Y in shader instead of UNPACK_FLIP_Y_WEBGL (avoids iOS Safari Metal black video bug)
  vec2 upright = vec2(a_texCoord.x, 1.0 - a_texCoord.y);
  v_maskUv = upright;
  if (u_sourceRotation == 1) {
    v_uv = vec2(upright.y, 1.0 - upright.x);
  } else if (u_sourceRotation == 2) {
    v_uv = vec2(1.0 - upright.x, 1.0 - upright.y);
  } else if (u_sourceRotation == 3) {
    v_uv = vec2(1.0 - upright.y, upright.x);
  } else {
    v_uv = upright;
  }
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;

out vec2 v_uv;

void main() {
  v_uv = a_texCoord;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

const MASK_GLSL_HELPER = `
float computeMaskWeight(
  vec2 uv,
  int maskType,
  vec2 center,
  vec2 size,
  float angleRad,
  float feather,
  int invert
) {
  if (maskType == 0) return 1.0;

  // Coordenadas centradas (em UV onde y=0 e topo ou base; normalizamos para y=0 topo visualmente)
  vec2 d = uv - center;
  float c = cos(-angleRad);
  float s = sin(-angleRad);
  vec2 r = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
  float f = max(0.005, feather * 0.45);
  float w = 1.0;

  if (maskType == 1) {
    // Linear gradient (tipo Filtro Graduado do Lightroom)
    w = 1.0 - smoothstep(-f, f, r.y);
  } else if (maskType == 2) {
    // Radial / Elipse (tipo Filtro Radial do Lightroom)
    vec2 norm = r / max(size, vec2(0.02));
    float dist = length(norm);
    w = 1.0 - smoothstep(max(0.0, 1.0 - f * 1.4), 1.0 + f * 1.4, dist);
  } else if (maskType == 3) {
    // Retangulo
    vec2 q = abs(r) - max(size, vec2(0.02));
    float sd = max(q.x, q.y);
    w = 1.0 - smoothstep(-f * 0.6, f * 0.6, sd);
  } else if (maskType == 4) {
    // Faixa / Espelho (Split)
    float sd = abs(r.y) - max(size.y, 0.02);
    w = 1.0 - smoothstep(-f * 0.7, f * 0.7, sd);
  }

  if (invert == 1) {
    w = 1.0 - w;
  }
  return clamp(w, 0.0, 1.0);
}
`;

export const PASS1_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_maskUv;
out vec4 outColor;

uniform sampler2D u_videoTex;
uniform sampler2D u_videoTexNext;
uniform sampler2D u_curvesLut;

uniform int u_interpMode; // 0=off, 1=blend, 2=optical-flow
uniform float u_interpAlpha;
uniform vec2 u_srcTexelSize;

uniform int u_bypassAdjust;
uniform int u_hasCurves;

// Iluminacao & Cor
uniform float u_exposure;
uniform float u_brilliance;
uniform float u_brightness;
uniform float u_contrast;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_temp;
uniform float u_tint;
uniform float u_saturation;
uniform float u_fade;

// HSL 8 canais
uniform vec3 u_hsl[8];

// Roda de cores 4 vias
uniform vec3 u_wheelShadows;
uniform vec3 u_wheelMidtones;
uniform vec3 u_wheelHighlights;
uniform vec3 u_wheelGlobal;

// Mascara estilo Lightroom (seletiva de cor/luz ou recorte alpha)
uniform int u_maskType; // 0=none, 1=linear, 2=radial, 3=rect, 4=split
uniform vec2 u_maskCenter;
uniform vec2 u_maskSize;
uniform float u_maskAngle;
uniform float u_maskFeather;
uniform int u_maskInvert;
uniform int u_maskMode; // 0=adjustment (Lightroom), 1=cutout (alpha)
uniform int u_maskShowOverlay; // 1 = mostra mascara vermelha estilo Lightroom

const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);
const float HSL_CENTERS[8] = float[8](
  0.0 / 360.0,
  30.0 / 360.0,
  60.0 / 360.0,
  120.0 / 360.0,
  180.0 / 360.0,
  225.0 / 360.0,
  275.0 / 360.0,
  315.0 / 360.0
);

${MASK_GLSL_HELPER}

vec3 rgb2hsl(vec3 c) {
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float l = 0.5 * (maxC + minC);
  float d = maxC - minC;
  float s = 0.0;
  float h = 0.0;
  if (d > 1e-5) {
    s = d / (1.0 - abs(2.0 * l - 1.0) + 1e-5);
    if (maxC == c.r) {
      h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
    } else if (maxC == c.g) {
      h = (c.b - c.r) / d + 2.0;
    } else {
      h = (c.r - c.g) / d + 4.0;
    }
    h /= 6.0;
  }
  return vec3(h, clamp(s, 0.0, 1.0), clamp(l, 0.0, 1.0));
}

float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

vec3 hsl2rgb(vec3 hsl) {
  float h = fract(hsl.x);
  float s = clamp(hsl.y, 0.0, 1.0);
  float l = clamp(hsl.z, 0.0, 1.0);
  if (s < 1e-5) {
    return vec3(l);
  }
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  return vec3(
    hue2rgb(p, q, h + 1.0 / 3.0),
    hue2rgb(p, q, h),
    hue2rgb(p, q, h - 1.0 / 3.0)
  );
}

// Guarda contra atan(0.0, 0.0) que retorna NaN na GPU Apple Metal (iPhone/iPad)
vec3 wheelOffsetRgb(vec2 xy) {
  float mag = length(xy);
  if (mag < 1e-4) {
    return vec3(0.0);
  }
  float angle = atan(xy.y, xy.x);
  mag = min(1.0, mag);
  vec3 dir = vec3(
    cos(angle),
    cos(angle - 2.0943951),
    cos(angle - 4.1887902)
  );
  float avg = (dir.r + dir.g + dir.b) / 3.0;
  return (dir - avg) * mag;
}

const vec2 FLOW_DIRS[8] = vec2[8](
  vec2( 1.0,  0.0),
  vec2(-1.0,  0.0),
  vec2( 0.0,  1.0),
  vec2( 0.0, -1.0),
  vec2( 0.7071,  0.7071),
  vec2(-0.7071,  0.7071),
  vec2( 0.7071, -0.7071),
  vec2(-0.7071, -0.7071)
);

float interpRgbDiff(vec3 a, vec3 b) {
  return dot(abs(a - b), vec3(0.299, 0.587, 0.114));
}

float evalFlowCost(vec2 uv, float a, vec2 v, vec2 texel) {
  vec2 p1A = clamp(uv - a * v, vec2(0.001), vec2(0.999));
  vec2 p1B = clamp(uv + (1.0 - a) * v, vec2(0.001), vec2(0.999));
  float d1 = interpRgbDiff(texture(u_videoTex, p1A).rgb, texture(u_videoTexNext, p1B).rgb);

  vec2 off = texel * 2.0;
  vec2 p2A = clamp(uv + off - a * v, vec2(0.001), vec2(0.999));
  vec2 p2B = clamp(uv + off + (1.0 - a) * v, vec2(0.001), vec2(0.999));
  float d2 = interpRgbDiff(texture(u_videoTex, p2A).rgb, texture(u_videoTexNext, p2B).rgb);

  float lenNorm = length(v / max(texel * 16.0, vec2(1e-4)));
  return (d1 + d2) * 0.5 + 0.003 * lenNorm;
}

vec4 sampleInterpolatedFrame(vec2 uv) {
  vec4 cA0 = texture(u_videoTex, uv);
  if (u_interpMode == 0) {
    return cA0;
  }
  float a = clamp(u_interpAlpha, 0.0, 1.0);
  vec4 cB0 = texture(u_videoTexNext, uv);
  vec3 blended = mix(cA0.rgb, cB0.rgb, a);
  if (u_interpMode == 1) {
    return vec4(blended, 1.0);
  }

  float baseCost = interpRgbDiff(cA0.rgb, cB0.rgb);
  if (baseCost < 0.008) {
    return vec4(blended, 1.0);
  }

  vec2 texel = max(u_srcTexelSize, vec2(1e-5));
  vec2 bestV = vec2(0.0);
  float bestCost = baseCost + 0.004;

  float radii[4] = float[4](10.0, 5.0, 2.5, 1.25);
  for (int lvl = 0; lvl < 4; lvl++) {
    vec2 stepUv = texel * radii[lvl];
    vec2 nextBestV = bestV;
    int dirCount = lvl >= 1 ? 8 : 4;
    for (int k = 0; k < 8; k++) {
      if (k >= dirCount) break;
      vec2 cand = bestV + FLOW_DIRS[k] * stepUv;
      float cost = evalFlowCost(uv, a, cand, texel);
      if (cost < bestCost) {
        bestCost = cost;
        nextBestV = cand;
      }
    }
    bestV = nextBestV;
  }

  vec3 warpA = texture(u_videoTex, clamp(uv - a * bestV, vec2(0.001), vec2(0.999))).rgb;
  vec3 warpB = texture(u_videoTexNext, clamp(uv + (1.0 - a) * bestV, vec2(0.001), vec2(0.999))).rgb;
  float matchErr = interpRgbDiff(warpA, warpB);
  float lowE = baseCost * 0.25;
  float highE = max(lowE + 0.004, baseCost * 1.05);
  float conf = 1.0 - smoothstep(lowE, highE, matchErr);
  return vec4(mix(blended, mix(warpA, warpB, a), conf), 1.0);
}

void main() {
  vec4 src = sampleInterpolatedFrame(v_uv);
  if (u_bypassAdjust == 1) {
    outColor = src;
    return;
  }

  vec3 orig = clamp(src.rgb, 0.0, 1.0);
  vec3 c = orig;

  // 1. Exposicao em espaco linearizado
  if (abs(u_exposure) > 1e-4) {
    vec3 lin = pow(max(c, vec3(1e-5)), vec3(2.2));
    lin *= exp2(u_exposure * 1.85);
    lin = lin / (1.0 + max(vec3(0.0), lin - 0.85) * 0.45);
    c = pow(clamp(lin, 1e-5, 1.0), vec3(1.0 / 2.2));
  }

  // 2. Luminosidade / Brilliance
  if (abs(u_brilliance) > 1e-4) {
    float l = dot(c, LUMA_W);
    float midMask = 1.0 - smoothstep(0.65, 1.0, l);
    float lift = u_brilliance * 0.36 * midMask * (1.0 - l * 0.45);
    c = clamp(c + lift * (0.35 + 0.65 * (1.0 - c)), 0.0, 1.0);
  }

  // 3. Brilho
  if (abs(u_brightness) > 1e-4) {
    c = clamp(c + u_brightness * 0.28, 0.0, 1.0);
  }

  // 4. Contraste
  if (abs(u_contrast) > 1e-4) {
    float k = 1.0 + u_contrast * 0.85;
    if (u_contrast < 0.0) {
      k = 1.0 + u_contrast * 0.65;
    }
    vec3 pivot = vec3(0.48);
    c = clamp((c - pivot) * k + pivot, 0.0, 1.0);
  }

  // 5. Destaques & Sombras
  if (abs(u_highlights) > 1e-4 || abs(u_shadows) > 1e-4) {
    float l = dot(c, LUMA_W);
    float shadowMask = pow(max(1e-5, 1.0 - smoothstep(0.0, 0.58, l)), 1.35);
    float highMask = pow(max(1e-5, smoothstep(0.42, 1.0, l)), 1.35);
    float delta = u_shadows * 0.42 * shadowMask + u_highlights * 0.42 * highMask;
    c = clamp(c + delta, 0.0, 1.0);
  }

  // 6. Temperatura & Matiz
  if (abs(u_temp) > 1e-4 || abs(u_tint) > 1e-4) {
    float prevL = dot(c, LUMA_W);
    c.r += u_temp * 0.20 + u_tint * 0.09;
    c.g -= u_tint * 0.16;
    c.b -= u_temp * 0.22 - u_tint * 0.09;
    c = max(c, vec3(0.0));
    float newL = dot(c, LUMA_W);
    if (newL > 1e-4) {
      c *= mix(1.0, prevL / newL, 0.65);
    }
    c = clamp(c, 0.0, 1.0);
  }

  // 7. Curvas RGB + Master
  if (u_hasCurves == 1) {
    c.r = texture(u_curvesLut, vec2((c.r * 255.0 + 0.5) / 256.0, 0.5)).r;
    c.g = texture(u_curvesLut, vec2((c.g * 255.0 + 0.5) / 256.0, 0.5)).g;
    c.b = texture(u_curvesLut, vec2((c.b * 255.0 + 0.5) / 256.0, 0.5)).b;
  }

  // 8. Roda de Cores (4 vias)
  {
    float l = dot(c, LUMA_W);
    float wShadow = 1.0 - smoothstep(0.05, 0.5, l);
    float wHigh = smoothstep(0.45, 0.95, l);
    float wMid = max(0.0, 1.0 - wShadow - wHigh);

    vec3 colOffset =
      wheelOffsetRgb(u_wheelShadows.xy) * 0.24 * wShadow +
      wheelOffsetRgb(u_wheelMidtones.xy) * 0.24 * wMid +
      wheelOffsetRgb(u_wheelHighlights.xy) * 0.24 * wHigh +
      wheelOffsetRgb(u_wheelGlobal.xy) * 0.20;

    float lumaOffset =
      u_wheelShadows.z * 0.25 * wShadow +
      u_wheelMidtones.z * 0.25 * wMid +
      u_wheelHighlights.z * 0.25 * wHigh +
      u_wheelGlobal.z * 0.25;

    c = clamp(c + colOffset + lumaOffset, 0.0, 1.0);
  }

  // 9. HSL 8 Canais
  {
    vec3 hsl = rgb2hsl(c);
    float satWeight = smoothstep(0.03, 0.20, hsl.y);
    if (satWeight > 1e-4) {
      float hueShift = 0.0;
      float satShift = 0.0;
      float lumShift = 0.0;

      for (int i = 0; i < 8; i++) {
        vec3 adj = u_hsl[i];
        if (abs(adj.x) + abs(adj.y) + abs(adj.z) < 1e-4) continue;
        float diff = abs(hsl.x - HSL_CENTERS[i]);
        diff = min(diff, 1.0 - diff);
        float rawW = max(0.0, 1.0 - diff / 0.135);
        float w = rawW > 1e-4 ? pow(rawW, 1.6) : 0.0;
        hueShift += adj.x * w * 0.10;
        satShift += adj.y * w;
        lumShift += adj.z * w;
      }

      hsl.x = fract(hsl.x + hueShift * satWeight);
      if (satShift >= 0.0) {
        hsl.y = clamp(hsl.y + satShift * (1.0 - hsl.y * 0.45) * satWeight, 0.0, 1.0);
      } else {
        hsl.y = clamp(hsl.y * (1.0 + satShift * satWeight), 0.0, 1.0);
      }
      hsl.z = clamp(hsl.z + lumShift * 0.30 * satWeight * (1.0 - abs(2.0 * hsl.z - 1.0) * 0.4), 0.0, 1.0);
      c = hsl2rgb(hsl);
    }
  }

  // 10. Saturacao Global
  if (abs(u_saturation) > 1e-4) {
    float l = dot(c, LUMA_W);
    float satScale = 1.0 + u_saturation;
    c = clamp(mix(vec3(l), c, satScale), 0.0, 1.0);
  }

  // 11. Esmaecer (Matte Fade)
  if (u_fade > 1e-4) {
    float lift = u_fade * 0.24;
    c = c * (1.0 - lift * 0.65) + lift;
  }

  // 12. Mascara estilo Lightroom (seletiva) ou Recorte Alpha
  float maskW = computeMaskWeight(
    v_maskUv,
    u_maskType,
    u_maskCenter,
    u_maskSize,
    u_maskAngle,
    u_maskFeather,
    u_maskInvert
  );

  float outAlpha = src.a;
  if (u_maskType > 0) {
    if (u_maskMode == 0) {
      // Lightroom selective mask: aplica ajustes somente onde maskW > 0
      c = mix(orig, c, maskW);
    } else {
      // Cutout mask: recorta o video com suavizacao
      outAlpha *= maskW;
    }
    if (u_maskShowOverlay == 1) {
      c = mix(c, vec3(1.0, 0.14, 0.14), maskW * 0.40);
    }
  }

  outColor = vec4(clamp(c, 0.0, 1.0), outAlpha);
}
`;

export const PASS2_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_maskUv;
out vec4 outColor;

uniform sampler2D u_pass1Tex;
uniform sampler2D u_bgImageTex;
uniform vec2 u_texelSize;

uniform int u_bypassAdjust;
uniform float u_videoAspect;
uniform float u_canvasAspect;
uniform int u_rotation;
uniform int u_mirrorH;
uniform int u_mirrorV;
uniform int u_scaleMode;

// Canvas Background (Preencher bordas / Fundo)
uniform int u_bgMode; // 0=solid/black, 1=gradient, 2=video blur, 3=image
uniform vec3 u_bgColor1;
uniform vec3 u_bgColor2;
uniform float u_bgGradAngle;
uniform float u_bgBlur; // 0..1
uniform float u_bgImageAspect;

// Recortar & Rotacao fina + Keyframes Zoom/Pan
uniform vec4 u_cropRect;
uniform float u_fineRotRad;
uniform float u_kfZoom;
uniform vec2 u_kfPan;
uniform int u_effectMask; // Bitmask: 1=cinema-glow, 2=retro-vhs, 4=rgb-glitch, 8=blur-dream, 16=noir-grain

// Animacao entrada/saida
uniform float u_animScale;
uniform vec2 u_animTranslate;
uniform float u_animOpacity;
uniform float u_animBlur;
uniform vec3 u_flashColor;
uniform float u_flashAlpha;

// Detalhes & Efeitos opticos
uniform float u_sharpen;
uniform float u_clarity;
uniform float u_vignette;
uniform float u_grain;
uniform float u_aberration;
uniform float u_time;

const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 coverUv(vec2 canvasUv, float srcAspect, float dstAspect) {
  vec2 p = canvasUv - 0.5;
  vec2 scale = (srcAspect > dstAspect)
    ? vec2(srcAspect / max(0.01, dstAspect), 1.0)
    : vec2(1.0, dstAspect / max(0.01, srcAspect));
  return p / scale + 0.5;
}

vec3 computeBackground(vec2 canvasUv) {
  if (u_bgMode == 0) {
    return u_bgColor1;
  }
  if (u_bgMode == 1) {
    vec2 dir = vec2(cos(u_bgGradAngle), sin(u_bgGradAngle));
    float t = clamp(dot(canvasUv - 0.5, dir) + 0.5, 0.0, 1.0);
    return mix(u_bgColor1, u_bgColor2, t);
  }
  if (u_bgMode == 3) {
    vec2 imgUv = coverUv(vec2(canvasUv.x, 1.0 - canvasUv.y), u_bgImageAspect, u_canvasAspect);
    return texture(u_bgImageTex, clamp(imgUv, vec2(0.001), vec2(0.999))).rgb;
  }
  // u_bgMode == 2: Fundo Desfocado do proprio video (Canvas Blur estilo CapCut!)
  float effAspect = (u_rotation == 1 || u_rotation == 3)
    ? (1.0 / max(0.01, u_videoAspect))
    : u_videoAspect;
  vec2 buv = coverUv(canvasUv, effAspect, u_canvasAspect);
  if (u_rotation == 1) buv = vec2(buv.y, 1.0 - buv.x);
  else if (u_rotation == 2) buv = vec2(1.0 - buv.x, 1.0 - buv.y);
  else if (u_rotation == 3) buv = vec2(1.0 - buv.y, buv.x);

  float r = (8.0 + u_bgBlur * 26.0);
  vec3 acc = vec3(0.0);
  acc += texture(u_pass1Tex, clamp(buv, vec2(0.002), vec2(0.998))).rgb * 0.20;
  acc += texture(u_pass1Tex, clamp(buv + vec2(r, 0.0) * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv - vec2(r, 0.0) * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv + vec2(0.0, r) * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv - vec2(0.0, r) * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv + vec2(r, r) * 0.75 * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv + vec2(-r, r) * 0.75 * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv + vec2(r, -r) * 0.75 * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  acc += texture(u_pass1Tex, clamp(buv + vec2(-r, -r) * 0.75 * u_texelSize, vec2(0.002), vec2(0.998))).rgb * 0.10;
  return acc * 0.85;
}

vec2 mapCanvasToVideoUv(vec2 canvasUv) {
  float totalScale = max(0.05, u_animScale * max(0.1, u_kfZoom));
  vec2 p = canvasUv - 0.5 - u_animTranslate - u_kfPan;
  p /= totalScale;

  if (abs(u_fineRotRad) > 0.0005) {
    float c = cos(-u_fineRotRad);
    float s = sin(-u_fineRotRad);
    vec2 pa = vec2(p.x * u_canvasAspect, p.y);
    pa = vec2(pa.x * c - pa.y * s, pa.x * s + pa.y * c);
    p = vec2(pa.x / max(0.01, u_canvasAspect), pa.y);
  }

  float cropW = max(0.05, 1.0 - u_cropRect.x - u_cropRect.z);
  float cropH = max(0.05, 1.0 - u_cropRect.y - u_cropRect.w);
  float croppedVideoAspect = u_videoAspect * (cropW / cropH);

  float effVideoAspect = (u_rotation == 1 || u_rotation == 3)
    ? (1.0 / max(0.01, croppedVideoAspect))
    : croppedVideoAspect;

  vec2 fitScale;
  if (u_scaleMode == 0) {
    if (effVideoAspect > u_canvasAspect) {
      fitScale = vec2(1.0, u_canvasAspect / effVideoAspect);
    } else {
      fitScale = vec2(effVideoAspect / u_canvasAspect, 1.0);
    }
  } else {
    if (effVideoAspect > u_canvasAspect) {
      fitScale = vec2(effVideoAspect / u_canvasAspect, 1.0);
    } else {
      fitScale = vec2(1.0, u_canvasAspect / effVideoAspect);
    }
  }

  vec2 uv = p / fitScale + 0.5;

  if (u_mirrorH == 1) uv.x = 1.0 - uv.x;
  if (u_mirrorV == 1) uv.y = 1.0 - uv.y;

  if (u_rotation == 1) uv = vec2(uv.y, 1.0 - uv.x);
  else if (u_rotation == 2) uv = vec2(1.0 - uv.x, 1.0 - uv.y);
  else if (u_rotation == 3) uv = vec2(1.0 - uv.y, uv.x);

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return vec2(-1.0);
  }

  float mappedX = u_cropRect.x + uv.x * cropW;
  float mappedY = u_cropRect.w + uv.y * cropH;
  return vec2(mappedX, mappedY);
}

vec4 sampleVideoSafe(vec2 uv) {
  return texture(u_pass1Tex, clamp(uv, vec2(0.0005), vec2(0.9995)));
}

void main() {
  vec2 uv = mapCanvasToVideoUv(v_uv);

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    outColor = vec4(computeBackground(v_uv), 1.0);
    return;
  }

  if (u_bypassAdjust == 0 && (u_effectMask & 4) != 0) {
    float band = floor(v_uv.y * 24.0);
    float rnd = hash12(vec2(band, floor(u_time * 12.0)));
    if (rnd > 0.72) {
      uv.x = clamp(uv.x + (rnd - 0.85) * 0.08, 0.001, 0.999);
    }
  }

  vec4 sampled = sampleVideoSafe(uv);
  vec3 col = sampled.rgb;
  float fgAlpha = sampled.a;

  float totalBlur = max(u_animBlur, (u_bypassAdjust == 0 && (u_effectMask & 8) != 0) ? 0.42 : 0.0);
  if (totalBlur > 0.005) {
    float r = totalBlur * 10.0;
    vec3 acc = col * 0.2;
    acc += sampleVideoSafe(uv + vec2(r, 0.0) * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv - vec2(r, 0.0) * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv + vec2(0.0, r) * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv - vec2(0.0, r) * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv + vec2(r, r) * 0.7 * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv + vec2(-r, r) * 0.7 * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv + vec2(r, -r) * 0.7 * u_texelSize).rgb * 0.1;
    acc += sampleVideoSafe(uv + vec2(-r, -r) * 0.7 * u_texelSize).rgb * 0.1;
    col = acc;
  }

  if (u_bypassAdjust == 0) {
    if ((u_effectMask & 1) != 0) {
      vec2 stepGlow = u_texelSize * 7.0;
      vec3 glow = (
        sampleVideoSafe(uv + vec2(stepGlow.x, 0.0)).rgb +
        sampleVideoSafe(uv - vec2(stepGlow.x, 0.0)).rgb +
        sampleVideoSafe(uv + vec2(0.0, stepGlow.y)).rgb +
        sampleVideoSafe(uv - vec2(0.0, stepGlow.y)).rgb
      ) * 0.25;
      col = clamp(col + max(vec3(0.0), glow - 0.58) * 0.65, 0.0, 1.0);
    }

    if ((u_effectMask & 2) != 0) {
      float shiftX = 0.005 + 0.002 * sin(u_time * 9.0);
      col.r = sampleVideoSafe(uv + vec2(shiftX, 0.0)).r;
      col.b = sampleVideoSafe(uv - vec2(shiftX, 0.0)).b;
      col *= 0.94 + 0.06 * sin(gl_FragCoord.y * 1.4);
    }

    if ((u_effectMask & 4) != 0) {
      float gShift = 0.012 * (0.5 + 0.5 * sin(u_time * 18.0));
      col.r = sampleVideoSafe(uv + vec2(gShift, 0.0)).r;
      col.b = sampleVideoSafe(uv - vec2(gShift, 0.0)).b;
    }

    if ((u_effectMask & 16) != 0) {
      float l = dot(col, LUMA_W);
      col = vec3(clamp((l - 0.48) * 1.35 + 0.48, 0.0, 1.0));
    }

    if (u_aberration > 0.005) {
      vec2 radial = v_uv - 0.5;
      float dist = length(radial);
      vec2 shift = radial * dist * u_aberration * 0.025;
      col.r = sampleVideoSafe(uv + shift).r;
      col.b = sampleVideoSafe(uv - shift).b;
    }

    if (u_sharpen > 0.005) {
      vec3 n = sampleVideoSafe(uv + vec2(0.0, u_texelSize.y)).rgb;
      vec3 s = sampleVideoSafe(uv - vec2(0.0, u_texelSize.y)).rgb;
      vec3 e = sampleVideoSafe(uv + vec2(u_texelSize.x, 0.0)).rgb;
      vec3 w = sampleVideoSafe(uv - vec2(u_texelSize.x, 0.0)).rgb;
      vec3 avg = (n + s + e + w) * 0.25;
      vec3 detail = clamp(col - avg, vec3(-0.18), vec3(0.18));
      col = clamp(col + detail * (u_sharpen * 1.65), 0.0, 1.0);
    }

    if (u_clarity > 0.005) {
      vec2 stepLarge = u_texelSize * 4.5;
      vec3 blurLarge = (
        sampleVideoSafe(uv + vec2(stepLarge.x, 0.0)).rgb +
        sampleVideoSafe(uv - vec2(stepLarge.x, 0.0)).rgb +
        sampleVideoSafe(uv + vec2(0.0, stepLarge.y)).rgb +
        sampleVideoSafe(uv - vec2(0.0, stepLarge.y)).rgb
      ) * 0.25;
      float l = dot(col, LUMA_W);
      float midMask = 4.0 * l * (1.0 - l);
      col = clamp(col + (col - blurLarge) * (u_clarity * 0.85 * midMask), 0.0, 1.0);
    }

    if (abs(u_vignette) > 0.005) {
      vec2 centered = (v_uv - 0.5) * 1.4142;
      float d = dot(centered, centered);
      float vig = smoothstep(0.28, 1.55, d);
      if (u_vignette < 0.0) {
        col *= 1.0 - vig * (-u_vignette) * 0.88;
      } else {
        col = mix(col, vec3(1.0), vig * u_vignette * 0.72);
      }
    }

    float effGrain = max(u_grain, ((u_effectMask & 16) != 0) ? 0.35 : (((u_effectMask & 2) != 0) ? 0.22 : 0.0));
    if (effGrain > 0.005) {
      float n = hash12(floor(gl_FragCoord.xy * 0.75) + fract(u_time * 37.0) * 100.0) - 0.5;
      float l = dot(col, LUMA_W);
      float grainMask = 0.5 + 0.5 * (1.0 - l);
      col = clamp(col + n * effGrain * 0.22 * grainMask, 0.0, 1.0);
    }
  }

  float totalAlpha = clamp(fgAlpha * u_animOpacity, 0.0, 1.0);
  if (totalAlpha < 0.999) {
    vec3 bg = computeBackground(v_uv);
    col = mix(bg, col, totalAlpha);
  }

  if (u_flashAlpha > 0.001) {
    col = mix(col, u_flashColor, clamp(u_flashAlpha, 0.0, 1.0));
  }

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

export const TRANSITION_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_maskUv;
out vec4 outColor;

uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform int u_transType;
uniform float u_progress; // 0..1

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  float p = clamp(u_progress, 0.0, 1.0);
  float smoothP = p * p * (3.0 - 2.0 * p);

  if (u_transType == 1) {
    // Dissolver (Crossfade)
    outColor = mix(texture(u_texA, v_uv), texture(u_texB, v_uv), smoothP);
    return;
  }

  if (u_transType == 2) {
    // Zoom In
    vec2 uvA = (v_uv - 0.5) / (1.0 + smoothP * 0.8) + 0.5;
    vec2 uvB = (v_uv - 0.5) / (0.45 + smoothP * 0.55) + 0.5;
    vec4 a = texture(u_texA, clamp(uvA, vec2(0.001), vec2(0.999)));
    vec4 b = texture(u_texB, clamp(uvB, vec2(0.001), vec2(0.999)));
    outColor = mix(a, b, smoothP);
    return;
  }

  if (u_transType == 3) {
    // Zoom Out
    vec2 uvA = (v_uv - 0.5) / max(0.35, 1.0 - smoothP * 0.55) + 0.5;
    vec2 uvB = (v_uv - 0.5) / (1.75 - smoothP * 0.75) + 0.5;
    vec4 a = texture(u_texA, clamp(uvA, vec2(0.001), vec2(0.999)));
    vec4 b = texture(u_texB, clamp(uvB, vec2(0.001), vec2(0.999)));
    outColor = mix(a, b, smoothP);
    return;
  }

  if (u_transType == 4) {
    // Slide Left
    float x = v_uv.x + smoothP;
    if (x < 1.0) outColor = texture(u_texA, vec2(x, v_uv.y));
    else outColor = texture(u_texB, vec2(x - 1.0, v_uv.y));
    return;
  }

  if (u_transType == 5) {
    // Slide Right
    float x = v_uv.x - smoothP;
    if (x >= 0.0) outColor = texture(u_texA, vec2(x, v_uv.y));
    else outColor = texture(u_texB, vec2(x + 1.0, v_uv.y));
    return;
  }

  if (u_transType == 6) {
    // Slide Up
    float y = v_uv.y - smoothP;
    if (y >= 0.0) outColor = texture(u_texA, vec2(v_uv.x, y));
    else outColor = texture(u_texB, vec2(v_uv.x, y + 1.0));
    return;
  }

  if (u_transType == 7 || u_transType == 8) {
    // Flash Preto (7) / Flash Branco (8)
    vec3 flashCol = u_transType == 7 ? vec3(0.0) : vec3(1.0);
    if (p < 0.5) {
      float k = p * 2.0;
      outColor = vec4(mix(texture(u_texA, v_uv).rgb, flashCol, k), 1.0);
    } else {
      float k = (p - 0.5) * 2.0;
      outColor = vec4(mix(flashCol, texture(u_texB, v_uv).rgb, k), 1.0);
    }
    return;
  }

  if (u_transType == 9) {
    // Glitch RGB
    float intensity = sin(p * 3.1415926);
    float band = floor(v_uv.y * 20.0);
    float rnd = hash12(vec2(band, floor(p * 18.0))) - 0.5;
    vec2 guv = vec2(clamp(v_uv.x + rnd * 0.14 * intensity, 0.001, 0.999), v_uv.y);
    vec3 ca = vec3(
      texture(u_texA, clamp(guv + vec2(0.02 * intensity, 0.0), 0.001, 0.999)).r,
      texture(u_texA, guv).g,
      texture(u_texA, clamp(guv - vec2(0.02 * intensity, 0.0), 0.001, 0.999)).b
    );
    vec3 cb = vec3(
      texture(u_texB, clamp(guv + vec2(0.02 * intensity, 0.0), 0.001, 0.999)).r,
      texture(u_texB, guv).g,
      texture(u_texB, clamp(guv - vec2(0.02 * intensity, 0.0), 0.001, 0.999)).b
    );
    outColor = vec4(mix(ca, cb, smoothP), 1.0);
    return;
  }

  if (u_transType == 10) {
    // Spin (Giro)
    float angle = sin(p * 3.1415926) * 2.2;
    float c = cos(angle);
    float s = sin(angle);
    vec2 q = v_uv - 0.5;
    vec2 ruv = vec2(q.x * c - q.y * s, q.x * s + q.y * c) + 0.5;
    vec4 a = texture(u_texA, clamp(ruv, vec2(0.001), vec2(0.999)));
    vec4 b = texture(u_texB, clamp(ruv, vec2(0.001), vec2(0.999)));
    outColor = mix(a, b, smoothP);
    return;
  }

  outColor = p < 0.5 ? texture(u_texA, v_uv) : texture(u_texB, v_uv);
}
`;

export const OVERLAY_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_maskUv;
out vec4 outColor;

uniform sampler2D u_baseTex;
uniform sampler2D u_overlayTex;

uniform float u_canvasAspect;
uniform float u_overlayAspect;
uniform vec2 u_ovCenter; // 0..1 (x left->right, y top->bottom)
uniform float u_ovScale; // 0.15..2.0
uniform float u_ovRotRad;
uniform float u_ovOpacity; // 0..1
uniform int u_blendMode; // 0=normal,1=screen,2=multiply,3=overlay,4=lighten,5=darken,6=soft-light
uniform int u_ovFlipY; // 1 when texture came from Pass 1 FBO (Y-up)

uniform int u_ovMaskType;
uniform vec2 u_ovMaskCenter;
uniform vec2 u_ovMaskSize;
uniform float u_ovMaskAngle;
uniform float u_ovMaskFeather;
uniform int u_ovMaskInvert;

${MASK_GLSL_HELPER}

vec3 applyBlend(vec3 base, vec3 blend, int mode) {
  if (mode == 1) return 1.0 - (1.0 - base) * (1.0 - blend); // Screen (Tela)
  if (mode == 2) return base * blend; // Multiply (Multiplicar)
  if (mode == 3) {
    // Overlay (Sobrepor)
    return mix(2.0 * base * blend, 1.0 - 2.0 * (1.0 - base) * (1.0 - blend), step(0.5, base));
  }
  if (mode == 4) return max(base, blend); // Lighten (Clarear)
  if (mode == 5) return min(base, blend); // Darken (Escurecer)
  if (mode == 6) {
    // Soft Light (Luz Suave)
    return mix(
      2.0 * base * blend + base * base * (1.0 - 2.0 * blend),
      sqrt(max(vec3(1e-5), base)) * (2.0 * blend - 1.0) + 2.0 * base * (1.0 - blend),
      step(0.5, blend)
    );
  }
  return blend;
}

void main() {
  vec4 base = texture(u_baseTex, v_uv);

  // Convert v_uv (y=0 bottom) into top-down canvas coordinates to match u_ovCenter (y=0 top)
  vec2 canvasTopDown = vec2(v_uv.x, 1.0 - v_uv.y);
  vec2 p = canvasTopDown - u_ovCenter;

  // Correct aspect ratio and apply rotation
  vec2 pa = vec2(p.x * u_canvasAspect, p.y);
  if (abs(u_ovRotRad) > 0.0005) {
    float c = cos(-u_ovRotRad);
    float s = sin(-u_ovRotRad);
    pa = vec2(pa.x * c - pa.y * s, pa.x * s + pa.y * c);
  }
  p = vec2(pa.x / max(0.01, u_canvasAspect), pa.y);

  // Fit overlay aspect inside scaled box
  vec2 boxScale = (u_overlayAspect > u_canvasAspect)
    ? vec2(u_ovScale, u_ovScale * (u_canvasAspect / max(0.01, u_overlayAspect)))
    : vec2(u_ovScale * (u_overlayAspect / max(0.01, u_canvasAspect)), u_ovScale);

  vec2 ovUv = p / max(vec2(0.01), boxScale) + 0.5;
  if (ovUv.x < 0.0 || ovUv.x > 1.0 || ovUv.y < 0.0 || ovUv.y > 1.0) {
    outColor = base;
    return;
  }

  vec2 texUv = u_ovFlipY == 1 ? vec2(ovUv.x, 1.0 - ovUv.y) : ovUv;
  vec4 ov = texture(u_overlayTex, texUv);
  float maskW = computeMaskWeight(
    ovUv,
    u_ovMaskType,
    u_ovMaskCenter,
    u_ovMaskSize,
    u_ovMaskAngle,
    u_ovMaskFeather,
    u_ovMaskInvert
  );

  float alpha = clamp(ov.a * u_ovOpacity * maskW, 0.0, 1.0);
  vec3 blended = applyBlend(base.rgb, ov.rgb, u_blendMode);
  outColor = vec4(mix(base.rgb, blended, alpha), 1.0);
}
`;
