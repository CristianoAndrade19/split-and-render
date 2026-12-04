export const PASS1_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_texCoord;

out vec2 v_uv;

void main() {
  // Flip Y in shader instead of UNPACK_FLIP_Y_WEBGL (avoids iOS Safari Metal black video bug)
  v_uv = vec2(a_texCoord.x, 1.0 - a_texCoord.y);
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

export const PASS1_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_videoTex;
uniform sampler2D u_curvesLut;

uniform int u_bypassAdjust;
uniform int u_hasCurves;

// Iluminacao & Cor (-1..1 ou 0..1 normalizados)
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

// HSL 8 canais: x=hue (-1..1), y=sat (-1..1), z=lum (-1..1)
uniform vec3 u_hsl[8];

// Roda de cores 4 vias: xy=chrominance (-1..1), z=luma (-1..1)
uniform vec3 u_wheelShadows;
uniform vec3 u_wheelMidtones;
uniform vec3 u_wheelHighlights;
uniform vec3 u_wheelGlobal;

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

// Converte deslocamento xy do disco de cor em offset RGB balanceado (luma neutro)
// Guarda contra atan(0.0, 0.0) que retorna NaN na GPU Apple Metal (iPhone/iPad)
vec3 wheelOffsetRgb(vec2 xy) {
  float mag = length(xy);
  if (mag < 1e-4) {
    return vec3(0.0);
  }
  float angle = atan(xy.y, xy.x);
  mag = min(1.0, mag);
  // 0 rad = Vermelho (+R), 2pi/3 = Verde (+G), 4pi/3 = Azul (+B)
  vec3 dir = vec3(
    cos(angle),
    cos(angle - 2.0943951),
    cos(angle - 4.1887902)
  );
  // Remove media para manter luminancia balanceada
  float avg = (dir.r + dir.g + dir.b) / 3.0;
  return (dir - avg) * mag;
}

void main() {
  vec4 src = texture(u_videoTex, v_uv);
  if (u_bypassAdjust == 1) {
    outColor = src;
    return;
  }

  vec3 c = clamp(src.rgb, 0.0, 1.0);

  // 1. Exposicao em espaco linearizado com shoulder suave
  if (abs(u_exposure) > 1e-4) {
    vec3 lin = pow(max(c, vec3(1e-5)), vec3(2.2));
    lin *= exp2(u_exposure * 1.85);
    // Compressao suave de altas-luzes (evita clipping duro)
    lin = lin / (1.0 + max(vec3(0.0), lin - 0.85) * 0.45);
    c = pow(clamp(lin, 1e-5, 1.0), vec3(1.0 / 2.2));
  }

  // 2. Luminosidade / Brilliance (recupera sombras e realca meios-tons)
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

  // 4. Contraste (curva S suave centrada em 0.48)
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

  // 6. Temperatura & Matiz (preservando luminancia percebida)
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

  // 7. Curvas RGB + Master (LUT 256x1)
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

  // 9. HSL 8 Canais (ponderacao angular suave por matiz e saturacao)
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
        // Banda de influencia suave (~45 graus de meia-largura)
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

  // 11. Esmaecer (Matte Fade - eleva o ponto preto suavemente)
  if (u_fade > 1e-4) {
    float lift = u_fade * 0.24;
    c = c * (1.0 - lift * 0.65) + lift;
  }

  outColor = vec4(clamp(c, 0.0, 1.0), src.a);
}
`;

export const PASS2_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_pass1Tex;
uniform vec2 u_texelSize;

uniform int u_bypassAdjust;
uniform float u_videoAspect;
uniform float u_canvasAspect;
uniform int u_rotation; // 0, 1(90), 2(180), 3(270)
uniform int u_mirrorH;
uniform int u_mirrorV;
uniform int u_scaleMode; // 0=fit, 1=fill

// Recortar & Rotacao fina + Keyframes Zoom/Pan (estilo Vegas)
uniform vec4 u_cropRect; // x=left, y=top, z=right, w=bottom (0..0.45)
uniform float u_fineRotRad;
uniform float u_kfZoom;
uniform vec2 u_kfPan;
uniform int u_effectPreset; // 0=none, 1=cinema-glow, 2=retro-vhs, 3=rgb-glitch, 4=blur-dream, 5=noir-grain

// Animacao entrada/saida
uniform float u_animScale;
uniform vec2 u_animTranslate;
uniform float u_animOpacity;
uniform float u_animBlur;
uniform vec3 u_flashColor;
uniform float u_flashAlpha;

// Detalhes & Efeitos opticos
uniform float u_sharpen; // 0..1
uniform float u_clarity; // 0..1
uniform float u_vignette; // -1..1
uniform float u_grain; // 0..1
uniform float u_aberration; // 0..1
uniform float u_time;

const vec3 LUMA_W = vec3(0.2126, 0.7152, 0.0722);

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 mapCanvasToVideoUv(vec2 canvasUv) {
  // Translacao e escala da animacao + Keyframe Zoom/Pan centrados no canvas
  float totalScale = max(0.05, u_animScale * max(0.1, u_kfZoom));
  vec2 p = canvasUv - 0.5 - u_animTranslate - u_kfPan;
  p /= totalScale;

  // Rotacao fina (Recortar + Keyframe) corrigida pelo aspecto do canvas
  if (abs(u_fineRotRad) > 0.0005) {
    float c = cos(-u_fineRotRad);
    float s = sin(-u_fineRotRad);
    vec2 pa = vec2(p.x * u_canvasAspect, p.y);
    pa = vec2(pa.x * c - pa.y * s, pa.x * s + pa.y * c);
    p = vec2(pa.x / max(0.01, u_canvasAspect), pa.y);
  }

  // Dimensoes efetivas da janela recortada
  float cropW = max(0.05, 1.0 - u_cropRect.x - u_cropRect.z);
  float cropH = max(0.05, 1.0 - u_cropRect.y - u_cropRect.w);
  float croppedVideoAspect = u_videoAspect * (cropW / cropH);

  // Aspecto efetivo apos rotacao de 90/270 graus
  float effVideoAspect = (u_rotation == 1 || u_rotation == 3)
    ? (1.0 / max(0.01, croppedVideoAspect))
    : croppedVideoAspect;

  vec2 fitScale;
  if (u_scaleMode == 0) {
    // Fit (contain)
    if (effVideoAspect > u_canvasAspect) {
      fitScale = vec2(1.0, u_canvasAspect / effVideoAspect);
    } else {
      fitScale = vec2(effVideoAspect / u_canvasAspect, 1.0);
    }
  } else {
    // Fill (cover)
    if (effVideoAspect > u_canvasAspect) {
      fitScale = vec2(effVideoAspect / u_canvasAspect, 1.0);
    } else {
      fitScale = vec2(1.0, u_canvasAspect / effVideoAspect);
    }
  }

  vec2 uv = p / fitScale + 0.5;

  if (u_mirrorH == 1) {
    uv.x = 1.0 - uv.x;
  }
  if (u_mirrorV == 1) {
    uv.y = 1.0 - uv.y;
  }

  if (u_rotation == 1) {
    uv = vec2(uv.y, 1.0 - uv.x);
  } else if (u_rotation == 2) {
    uv = vec2(1.0 - uv.x, 1.0 - uv.y);
  } else if (u_rotation == 3) {
    uv = vec2(1.0 - uv.y, uv.x);
  }

  // Rejeita fora do quadro recortado antes de remapear para o sub-retangulo
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return vec2(-1.0);
  }

  // Mapeia [0..1] para a area recortada [left..1-right] x [bottom..1-top]
  float mappedX = u_cropRect.x + uv.x * cropW;
  float mappedY = u_cropRect.w + uv.y * cropH;
  return vec2(mappedX, mappedY);
}

vec3 sampleVideoSafe(vec2 uv) {
  return texture(u_pass1Tex, clamp(uv, vec2(0.0005), vec2(0.9995))).rgb;
}

void main() {
  vec2 uv = mapCanvasToVideoUv(v_uv);

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  // Efeito Glitch RGB (deslocamento horizontal animado por faixas)
  if (u_bypassAdjust == 0 && u_effectPreset == 3) {
    float band = floor(v_uv.y * 24.0);
    float rnd = hash12(vec2(band, floor(u_time * 12.0)));
    if (rnd > 0.72) {
      uv.x = clamp(uv.x + (rnd - 0.85) * 0.08, 0.001, 0.999);
    }
  }

  vec3 col = sampleVideoSafe(uv);

  // Desfoque de animacao ou efeito Sonho Desfocado
  float totalBlur = max(u_animBlur, (u_bypassAdjust == 0 && u_effectPreset == 4) ? 0.42 : 0.0);
  if (totalBlur > 0.005) {
    float r = totalBlur * 10.0;
    vec3 acc = col * 0.2;
    acc += sampleVideoSafe(uv + vec2(r, 0.0) * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv - vec2(r, 0.0) * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv + vec2(0.0, r) * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv - vec2(0.0, r) * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv + vec2(r, r) * 0.7 * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv + vec2(-r, r) * 0.7 * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv + vec2(r, -r) * 0.7 * u_texelSize) * 0.1;
    acc += sampleVideoSafe(uv + vec2(-r, -r) * 0.7 * u_texelSize) * 0.1;
    col = acc;
  }

  if (u_bypassAdjust == 0) {
    // Efeito Brilho Cinema (bloom suave em altas-luzes)
    if (u_effectPreset == 1) {
      vec2 stepGlow = u_texelSize * 7.0;
      vec3 glow = (
        sampleVideoSafe(uv + vec2(stepGlow.x, 0.0)) +
        sampleVideoSafe(uv - vec2(stepGlow.x, 0.0)) +
        sampleVideoSafe(uv + vec2(0.0, stepGlow.y)) +
        sampleVideoSafe(uv - vec2(0.0, stepGlow.y))
      ) * 0.25;
      vec3 bright = max(vec3(0.0), glow - 0.58);
      col = clamp(col + bright * 0.65, 0.0, 1.0);
    }

    // Efeito VHS Retro (scanlines + crominancia deslocada)
    if (u_effectPreset == 2) {
      float shiftX = 0.005 + 0.002 * sin(u_time * 9.0);
      col.r = sampleVideoSafe(uv + vec2(shiftX, 0.0)).r;
      col.b = sampleVideoSafe(uv - vec2(shiftX, 0.0)).b;
      float scan = 0.94 + 0.06 * sin(gl_FragCoord.y * 1.4);
      col *= scan;
    }

    // Efeito Glitch RGB separacao de canais
    if (u_effectPreset == 3) {
      float gShift = 0.012 * (0.5 + 0.5 * sin(u_time * 18.0));
      col.r = sampleVideoSafe(uv + vec2(gShift, 0.0)).r;
      col.b = sampleVideoSafe(uv - vec2(gShift, 0.0)).b;
    }

    // Efeito Noir Granulado
    if (u_effectPreset == 5) {
      float l = dot(col, LUMA_W);
      col = vec3(clamp((l - 0.48) * 1.35 + 0.48, 0.0, 1.0));
    }

    // Aberracao Cromatica radial nas bordas
    if (u_aberration > 0.005) {
      vec2 radial = v_uv - 0.5;
      float dist = length(radial);
      vec2 shift = radial * dist * u_aberration * 0.025;
      col.r = sampleVideoSafe(uv + shift).r;
      col.b = sampleVideoSafe(uv - shift).b;
    }

    // Nitidez (5-tap unsharp mask com limitador anti-halo)
    if (u_sharpen > 0.005) {
      vec3 n = sampleVideoSafe(uv + vec2(0.0, u_texelSize.y));
      vec3 s = sampleVideoSafe(uv - vec2(0.0, u_texelSize.y));
      vec3 e = sampleVideoSafe(uv + vec2(u_texelSize.x, 0.0));
      vec3 w = sampleVideoSafe(uv - vec2(u_texelSize.x, 0.0));
      vec3 avg = (n + s + e + w) * 0.25;
      vec3 detail = clamp(col - avg, vec3(-0.18), vec3(0.18));
      col = clamp(col + detail * (u_sharpen * 1.65), 0.0, 1.0);
    }

    // Clareza (micro-contraste de raio largo nos meios-tons)
    if (u_clarity > 0.005) {
      vec2 stepLarge = u_texelSize * 4.5;
      vec3 blurLarge = (
        sampleVideoSafe(uv + vec2(stepLarge.x, 0.0)) +
        sampleVideoSafe(uv - vec2(stepLarge.x, 0.0)) +
        sampleVideoSafe(uv + vec2(0.0, stepLarge.y)) +
        sampleVideoSafe(uv - vec2(0.0, stepLarge.y))
      ) * 0.25;
      float l = dot(col, LUMA_W);
      float midMask = 4.0 * l * (1.0 - l);
      col = clamp(col + (col - blurLarge) * (u_clarity * 0.85 * midMask), 0.0, 1.0);
    }

    // Vinheta eliptica (<0 escurece bordas, >0 clareia bordas)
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

    // Granulacao organica animada
    float effGrain = max(u_grain, u_effectPreset == 5 ? 0.35 : (u_effectPreset == 2 ? 0.22 : 0.0));
    if (effGrain > 0.005) {
      float n = hash12(floor(gl_FragCoord.xy * 0.75) + fract(u_time * 37.0) * 100.0) - 0.5;
      float l = dot(col, LUMA_W);
      float grainMask = 0.5 + 0.5 * (1.0 - l);
      col = clamp(col + n * effGrain * 0.22 * grainMask, 0.0, 1.0);
    }
  }

  // Opacidade (Fade In / Fade Out) sobre preto
  col *= clamp(u_animOpacity, 0.0, 1.0);

  // Flash de entrada / saida
  if (u_flashAlpha > 0.001) {
    col = mix(col, u_flashColor, clamp(u_flashAlpha, 0.0, 1.0));
  }

  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;
