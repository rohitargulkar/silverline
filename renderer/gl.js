// GPU develop pipeline (WebGL2). All adjustments are shaders over a linear-light half-float image,
// so the original RAW pixels are never changed.
//
//   decoded RAW (linear) ──► compose AI layers (only inside their masks) ──► develop shader ──► screen / export
//
// Texture convention: v = 0 is the TOP row of the photo.

import { curveLUT, wbMultipliers } from './settings.js';

const VERT = `#version 300 es
in vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }`;

const COMMON = `#version 300 es
precision highp float;
float lum(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 oetf(vec3 c){ c = max(c, 0.0); return mix(c * 12.92, 1.055 * pow(c, vec3(1.0/2.4)) - 0.055, step(0.0031308, c)); }
vec3 eotf(vec3 c){ return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
`;

// Puts one AI layer into the base image. Outside the layer's mask the base pixel is copied untouched.
const COMPOSE = COMMON + `
uniform sampler2D uBase, uLayer, uLMask; uniform vec2 uSize; uniform vec4 uRect;
out vec4 o;
void main(){
  vec2 uv = gl_FragCoord.xy / uSize;
  vec4 c = texture(uBase, uv);
  vec2 lu = (uv - uRect.xy) / uRect.zw;
  if (all(greaterThanEqual(lu, vec2(0.0))) && all(lessThanEqual(lu, vec2(1.0)))) {
    float m = texture(uLMask, lu).r;
    if (m > 0.0) c.rgb = mix(c.rgb, eotf(texture(uLayer, lu).rgb), m);
  }
  o = c;
}`;

const DEVELOP = COMMON + `
uniform sampler2D uSrc, uCurve, uMask;
uniform vec2 uTexel; uniform float uSrcLod; uniform float uTargetH; uniform vec2 uImgOrigin, uImgSize;
uniform vec2 uCropXY, uCropWH; uniform float uAngle, uAspect;
uniform vec3 uWB; uniform float uExpo, uHi, uSh, uWh, uBl, uCon, uVib, uSat, uSharp, uVig, uClar, uClarLod;
uniform vec3 uHsl[8];
uniform int uMaskOn, uNeutral, uClip; uniform vec3 uBg;
// Local masks (Masks panel): up to 8. uLA = exposure, highlights, shadows, contrast; uLB = temp, tint, saturation, invert.
uniform sampler2D uLM0, uLM1, uLM2, uLM3, uLM4, uLM5, uLM6, uLM7;
uniform vec4 uLA[8], uLB[8], uLC[8], uLR[8], uLQ[8]; uniform int uLN, uLShow;

out vec4 o;

vec3 aces(vec3 x){ return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
vec3 rgb2hsl(vec3 c){
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), l = (mx + mn) * 0.5, d = mx - mn;
  if (d < 1e-6) return vec3(0.0, 0.0, l);
  float s = l > 0.5 ? d / (2.0 - mx - mn) : d / (mx + mn), h;
  if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (mx == c.g) h = (c.b - c.r) / d + 2.0; else h = (c.r - c.g) / d + 4.0;
  return vec3(h / 6.0, s, l);
}
float h2c(float p, float q, float t){ t = fract(t); if (t < 1.0/6.0) return p + (q - p) * 6.0 * t; if (t < 0.5) return q; if (t < 2.0/3.0) return p + (q - p) * (2.0/3.0 - t) * 6.0; return p; }
vec3 hsl2rgb(vec3 h){
  if (h.y <= 0.0) return vec3(h.z);
  float q = h.z < 0.5 ? h.z * (1.0 + h.y) : h.z + h.y - h.z * h.y, p = 2.0 * h.z - q;
  return vec3(h2c(p, q, h.x + 1.0/3.0), h2c(p, q, h.x), h2c(p, q, h.x - 1.0/3.0));
}
// 8 hue bands, triangular weights between neighbouring centres (degrees).
const float CENT[9] = float[9](0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 280.0, 320.0, 360.0);

// full strength between low and high, fading out over q.x below and q.y above (Lightroom's 4 points)
float rangeW(vec4 r, vec4 q, float l) {
  if (r.x < 0.5) return 1.0;
  float a = r.y > 0.0005 ? smoothstep(r.y - max(q.x, 1e-3), r.y, l) : 1.0;
  float b = r.z < 0.9995 ? 1.0 - smoothstep(r.z, r.z + max(q.y, 1e-3), l) : 1.0;
  return a * b;
}

void main(){
  vec2 px = vec2(gl_FragCoord.x, uTargetH - gl_FragCoord.y);
  vec2 cuv = (px - uImgOrigin) / uImgSize;
  if (any(lessThan(cuv, vec2(-1e-4))) || any(greaterThan(cuv, vec2(1.0001)))) { o = vec4(uBg, 1.0); return; }
  cuv = clamp(cuv, vec2(0.0), vec2(1.0));
  // crop + straighten: output -> source position
  vec2 p = uCropXY + cuv * uCropWH;
  vec2 q = (p - 0.5) * vec2(uAspect, 1.0);
  float cs = cos(uAngle), sn = sin(uAngle);
  q = vec2(cs * q.x + sn * q.y, -sn * q.x + cs * q.y);
  vec2 s = q / vec2(uAspect, 1.0) + 0.5;
  // Outside the photo only if clearly outside: rounding on the edge rows must not paint grey dashes.
  if (any(lessThan(s, vec2(-1e-3))) || any(greaterThan(s, vec2(1.001)))) { o = vec4(0.06, 0.06, 0.06, 1.0); return; }
  s = clamp(s, vec2(0.0), vec2(1.0));

  // Fixed mip level: the early returns above break the GPU's own level guess on the photo's
  // edge rows, which made the border read a tiny blurred copy of the whole photo (a bright line).
  vec3 c = textureLod(uSrc, s, uSrcLod).rgb;
  if (uNeutral == 1) { o = vec4(clamp(oetf(c), 0.0, 1.0), 1.0); return; }   // what the AI sees

  if (uSharp > 0.0) {
    vec3 n = (textureLod(uSrc, s + vec2(uTexel.x, 0.0), uSrcLod).rgb + textureLod(uSrc, s - vec2(uTexel.x, 0.0), uSrcLod).rgb +
              textureLod(uSrc, s + vec2(0.0, uTexel.y), uSrcLod).rgb + textureLod(uSrc, s - vec2(0.0, uTexel.y), uSrcLod).rgb) * 0.25;
    c = max(c + uSharp * (c - n), 0.0);
  }

  // local masks: how much each mask covers this pixel, and the summed local adjustments
  // brightness range (Lightroom's luminance range): uLR = (mode, low, high, feather), mode 0 off,
  // 1 = limits a drawn/AI mask, 2 = brightness-only mask. Measured on the photo before local edits.
  float rl = pow(clamp(lum(c * uWB * exp2(uExpo + 0.25)), 0.0, 1.0), 1.0 / 2.2);
  float m0 = uLN > 0 ? abs(uLB[0].w - (uLR[0].x > 1.5 ? 1.0 : texture(uLM0, s).r) * rangeW(uLR[0], uLQ[0], rl)) : 0.0;
  float m1 = uLN > 1 ? abs(uLB[1].w - (uLR[1].x > 1.5 ? 1.0 : texture(uLM1, s).r) * rangeW(uLR[1], uLQ[1], rl)) : 0.0;
  float m2 = uLN > 2 ? abs(uLB[2].w - (uLR[2].x > 1.5 ? 1.0 : texture(uLM2, s).r) * rangeW(uLR[2], uLQ[2], rl)) : 0.0;
  float m3 = uLN > 3 ? abs(uLB[3].w - (uLR[3].x > 1.5 ? 1.0 : texture(uLM3, s).r) * rangeW(uLR[3], uLQ[3], rl)) : 0.0;
  float m4 = uLN > 4 ? abs(uLB[4].w - (uLR[4].x > 1.5 ? 1.0 : texture(uLM4, s).r) * rangeW(uLR[4], uLQ[4], rl)) : 0.0;
  float m5 = uLN > 5 ? abs(uLB[5].w - (uLR[5].x > 1.5 ? 1.0 : texture(uLM5, s).r) * rangeW(uLR[5], uLQ[5], rl)) : 0.0;
  float m6 = uLN > 6 ? abs(uLB[6].w - (uLR[6].x > 1.5 ? 1.0 : texture(uLM6, s).r) * rangeW(uLR[6], uLQ[6], rl)) : 0.0;
  float m7 = uLN > 7 ? abs(uLB[7].w - (uLR[7].x > 1.5 ? 1.0 : texture(uLM7, s).r) * rangeW(uLR[7], uLQ[7], rl)) : 0.0;
  vec4 LA = m0 * uLA[0] + m1 * uLA[1] + m2 * uLA[2] + m3 * uLA[3] + m4 * uLA[4] + m5 * uLA[5] + m6 * uLA[6] + m7 * uLA[7];
  vec3 LB = m0 * uLB[0].xyz + m1 * uLB[1].xyz + m2 * uLB[2].xyz + m3 * uLB[3].xyz + m4 * uLB[4].xyz + m5 * uLB[5].xyz + m6 * uLB[6].xyz + m7 * uLB[7].xyz;
  float LCl = m0 * uLC[0].x + m1 * uLC[1].x + m2 * uLC[2].x + m3 * uLC[3].x + m4 * uLC[4].x + m5 * uLC[5].x + m6 * uLC[6].x + m7 * uLC[7].x;
  float mShow = 0.0; if (uLShow == 0) mShow = m0; if (uLShow == 1) mShow = m1; if (uLShow == 2) mShow = m2; if (uLShow == 3) mShow = m3; if (uLShow == 4) mShow = m4; if (uLShow == 5) mShow = m5; if (uLShow == 6) mShow = m6; if (uLShow == 7) mShow = m7;
  // white balance + exposure (linear light), plus local temp/tint/exposure
  c *= uWB * exp2(uExpo + LA.x + 0.25) * exp2(vec3(LB.x * 0.5, -LB.y * 0.35, -LB.x * 0.5));
  // highlights / shadows: gain by how far a pixel is from middle grey, in stops
  float ev = log2(max(lum(c), 1e-5) / 0.18);
  float hw = smoothstep(-0.5, 2.5, ev), sw = 1.0 - smoothstep(-5.0, 0.0, ev);
  c *= exp2((uHi + LA.y) * 1.6 * hw + (uSh + LA.z) * 1.6 * sw);
  // clarity: midtone local contrast against a blurred copy (from the mipmaps, so the same
  // relative radius at preview and full size)
  float clar = uClar + LCl;
  if (clar != 0.0) {
    vec3 bl = textureLod(uSrc, s, uClarLod).rgb * uWB * exp2(uExpo + LA.x + 0.25);
    float d = clamp(log2(max(lum(c), 1e-5)) - log2(max(lum(bl), 1e-5)), -2.0, 2.0);
    float evc = log2(max(lum(c), 1e-5) / 0.18);
    c *= exp2(clar * 0.7 * d * exp(-evc * evc / 10.0));
  }
  // base tone curve to display
  vec3 y = oetf(aces(c));
  // contrast (S-curve around mid), whites, blacks
  float k = clamp(uCon + LA.w, -1.0, 1.5) * 0.9;
  y = y + k * (y - 0.5) * y * (1.0 - y) * 2.0;
  y *= 1.0 + uWh * 0.4 * smoothstep(0.25, 1.0, y);
  vec3 bw = 1.0 - smoothstep(0.0, 0.4, y);
  y += uBl * 0.15 * bw * bw;
  y = clamp(y, 0.0, 1.0);
  // point curve
  vec3 t = y * (255.0/256.0) + 0.5/256.0;
  y = vec3(texture(uCurve, vec2(t.r, 0.5)).r, texture(uCurve, vec2(t.g, 0.5)).r, texture(uCurve, vec2(t.b, 0.5)).r);
  // HSL bands
  vec3 hs = rgb2hsl(y);
  if (hs.y > 0.0) {
    float deg = hs.x * 360.0, dh = 0.0, ds = 0.0, dl = 0.0;
    for (int i = 0; i < 8; i++) {
      float a = CENT[i], b = CENT[i + 1];
      if (deg >= a && deg < b) {
        float f = (deg - a) / (b - a);
        int j = (i + 1) % 8;
        vec3 v = uHsl[i] * (1.0 - f) + uHsl[j] * f;
        dh = v.x; ds = v.y; dl = v.z;
      }
    }
    hs.x = fract(hs.x + dh * 30.0 / 360.0 + 1.0);
    hs.y = clamp(hs.y * (1.0 + ds), 0.0, 1.0);
    hs.z = clamp(hs.z + dl * 0.25 * hs.y, 0.0, 1.0);
    y = hsl2rgb(hs);
  }
  // vibrance (protects already-saturated colours) and saturation
  float l = lum(y), sat = max(y.r, max(y.g, y.b)) - min(y.r, min(y.g, y.b));
  y = mix(vec3(l), y, 1.0 + uVib * (1.0 - sat) * 0.9);
  y = mix(vec3(l), y, max(0.0, 1.0 + uSat + LB.z));
  // post-crop vignette
  if (uVig != 0.0) {
    float ar = (uCropWH.x * uAspect) / uCropWH.y;
    float d = length((cuv - 0.5) * vec2(ar, 1.0)) / length(vec2(ar, 1.0) * 0.5);
    float v = smoothstep(0.35, 1.05, d);
    y = uVig < 0.0 ? y * (1.0 + uVig * v * 0.85) : mix(y, vec3(1.0), uVig * v * 0.8);
  }
  // clipping warning (like Lightroom's J): pure white shows red, pure black shows blue
  if (uClip > 0) {
    float m = max(y.r, max(y.g, y.b)), n = min(y.r, min(y.g, y.b));
    if ((uClip & 2) != 0 && n >= 0.998) y = vec3(1.0, 0.1, 0.1);
    else if ((uClip & 1) != 0 && m <= 0.002) y = vec3(0.15, 0.4, 1.0);
  }
  if (uMaskOn == 1) { float m = texture(uMask, s).r; y = mix(y, vec3(1.0, 0.25, 0.3), m * 0.55); }
  if (uLShow >= 0) y = mix(y, vec3(1.0, 0.25, 0.3), mShow * 0.5);
  o = vec4(clamp(y, 0.0, 1.0), 1.0);
}`;

function half2float(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  if (e === 0) return s * 6.103515625e-5 * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

export class Pipeline {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl; this.canvas = canvas;
    gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('OES_texture_float_linear');
    this.progDev = this.program(DEVELOP);
    this.progComp = this.program(COMPOSE);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.curveTex = this.tex(256, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
    this.identityLUT = curveLUT([[0, 0], [1, 1]]);
    this.maskTex = null;
    this.layerTex = new Map(); // layer id -> {img, mask}
    this.localTex = new Map(); // local mask id -> texture
    this.src = {}; // 'preview' | 'full' -> {tex, w, h, composed}
  }

  program(fs) {
    const gl = this.gl;
    const mk = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, VERT)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, 'aPos'); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    p.u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); const name = a.name.replace(/\[0\]$/, ''); p.u[name] = gl.getUniformLocation(p, a.name); }
    return p;
  }

  tex(w, h, internal, format, type, data, filter = this.gl.LINEAR, mip = false) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (mip) gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  }

  // buffer: ArrayBuffer of rawtool's "SLRW" file
  loadSource(kind, buffer) {
    const gl = this.gl, dv = new DataView(buffer);
    const w = dv.getUint32(4, true), h = dv.getUint32(8, true);
    const px = new Uint16Array(buffer, 12, w * h * 4);
    const old = this.src[kind];
    if (old) { gl.deleteTexture(old.tex); if (old.composed) gl.deleteTexture(old.composed); }
    const tex = this.tex(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, px, gl.LINEAR, true);
    this.src[kind] = { tex, w, h, composed: null, px };
    if (kind === 'preview') this.previewPixels = px;
    return { w, h };
  }

  dropSource(kind) {
    const s = this.src[kind]; if (!s) return;
    this.gl.deleteTexture(s.tex); if (s.composed) this.gl.deleteTexture(s.composed);
    delete this.src[kind];
  }

  // AI layers: image + feathered mask, each a canvas/ImageBitmap.
  setLayerTextures(id, image, mask) {
    const gl = this.gl;
    const up = (src) => {
      const t = this.tex(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
      return t;
    };
    const old = this.layerTex.get(id);
    if (old) { gl.deleteTexture(old.img); gl.deleteTexture(old.mask); }
    this.layerTex.set(id, { img: up(image), mask: up(mask) });
    this.invalidateComposite();
  }
  hasLayer(id) { return this.layerTex.has(id); }
  // Local masks (grey image, white = selected), sampled in photo coordinates.
  setLocalMask(id, src) {
    const gl = this.gl, old = this.localTex.get(id);
    if (old) gl.deleteTexture(old);
    const t = this.tex(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
    this.localTex.set(id, t);
  }
  hasLocalMask(id) { return this.localTex.has(id); }
  clearLocalMasks() { for (const t of this.localTex.values()) this.gl.deleteTexture(t); this.localTex.clear(); }
  clearLayers() { for (const v of this.layerTex.values()) { this.gl.deleteTexture(v.img); this.gl.deleteTexture(v.mask); } this.layerTex.clear(); this.invalidateComposite(); }
  invalidateComposite() { for (const s of Object.values(this.src)) { if (s.composed) this.gl.deleteTexture(s.composed); s.composed = null; s.composedKey = null; } }

  // Base image with the enabled AI layers baked in (cached until layers change).
  composed(kind, layers) {
    const gl = this.gl, s = this.src[kind];
    const active = (layers || []).filter((l) => l.enabled && this.layerTex.has(l.id));
    if (!active.length) return s.tex;
    const key = active.map((l) => l.id).join(',');
    if (s.composed && s.composedKey === key) return s.composed;
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING), prevVp = gl.getParameter(gl.VIEWPORT);
    const prevProg = gl.getParameter(gl.CURRENT_PROGRAM);
    let read = s.tex, made = [];
    for (const l of active) {
      const out = this.tex(s.w, s.h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, null, gl.LINEAR);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, out, 0);
      gl.viewport(0, 0, s.w, s.h);
      gl.useProgram(this.progComp);
      const u = this.progComp.u, lt = this.layerTex.get(l.id);
      this.bindTex(0, read, u.uBase); this.bindTex(1, lt.img, u.uLayer); this.bindTex(2, lt.mask, u.uLMask);
      gl.uniform2f(u.uSize, s.w, s.h);
      gl.uniform4f(u.uRect, l.rect.x, l.rect.y, l.rect.w, l.rect.h);
      gl.bindVertexArray(this.vao); gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb);
      made.push(out); read = out;
    }
    for (const t of made.slice(0, -1)) gl.deleteTexture(t);
    gl.bindTexture(gl.TEXTURE_2D, read);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    s.composed = read; s.composedKey = key;
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb); gl.viewport(prevVp[0], prevVp[1], prevVp[2], prevVp[3]); gl.useProgram(prevProg);
    return read;
  }

  bindTex(unit, tex, loc) { const gl = this.gl; gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(loc, unit); }

  setMask(canvas) {
    const gl = this.gl;
    if (!this.maskTex) this.maskTex = this.tex(1, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null, gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  }

  // Draw the develop shader.
  //  opts: kind, settings, info, target {w,h}, imgRect {x,y,w,h} in target px (top-left origin),
  //        before (bool), neutral, showMask, cropOverride, sharpenScale
  draw(o) {
    const gl = this.gl, s = this.src[o.kind];
    if (!s) return;
    const st = o.settings, before = !!o.before;
    const p = this.progDev, u = p.u;
    gl.useProgram(p);
    const srcTex = before ? s.tex : this.composed(o.kind, st.layers);
    this.bindTex(0, srcTex, u.uSrc);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    const lut = before ? this.identityLUT : (this._lutFor === JSON.stringify(st.curve) ? null : curveLUT(st.curve));
    if (lut) { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, lut); this._lutFor = before ? null : JSON.stringify(st.curve); }
    gl.uniform1i(u.uCurve, 1);
    if (this.maskTex) this.bindTex(2, this.maskTex, u.uMask);
    gl.uniform1i(u.uMaskOn, o.showMask && this.maskTex ? 1 : 0);
    gl.uniform1i(u.uNeutral, o.neutral ? 1 : 0);
    gl.uniform1i(u.uClip, before || o.neutral ? 0 : (o.clip || 0));
    const sc = o.sharpenScale || 1;
    gl.uniform2f(u.uTexel, sc / s.w, sc / s.h);
    gl.uniform1f(u.uTargetH, o.target.h);
    gl.uniform2f(u.uImgOrigin, o.imgRect.x, o.imgRect.y);
    gl.uniform2f(u.uImgSize, o.imgRect.w, o.imgRect.h);
    const cr = o.cropOverride || st.crop;
    gl.uniform2f(u.uCropXY, cr.x, cr.y); gl.uniform2f(u.uCropWH, cr.w, cr.h);
    gl.uniform1f(u.uSrcLod, Math.max(0, Math.log2(Math.max((cr.w * s.w) / o.imgRect.w, (cr.h * s.h) / o.imgRect.h))));
    gl.uniform1f(u.uAngle, (cr.angle || 0) * Math.PI / 180);
    gl.uniform1f(u.uAspect, s.w / s.h);
    const z = before;
    gl.uniform3fv(u.uWB, z ? [1, 1, 1] : wbMultipliers(st, o.info));
    gl.uniform1f(u.uExpo, z ? 0 : st.exposure);
    gl.uniform1f(u.uHi, z ? 0 : st.highlights / 100);
    gl.uniform1f(u.uSh, z ? 0 : st.shadows / 100);
    gl.uniform1f(u.uWh, z ? 0 : st.whites / 100);
    gl.uniform1f(u.uBl, z ? 0 : st.blacks / 100);
    gl.uniform1f(u.uCon, z ? 0 : st.contrast / 100);
    gl.uniform1f(u.uVib, z ? 0 : st.vibrance / 100);
    gl.uniform1f(u.uSat, z ? 0 : st.saturation / 100);
    gl.uniform1f(u.uSharp, z ? 0 : (st.sharpen / 100) * 0.9);
    gl.uniform1f(u.uVig, z ? 0 : st.vignette / 100);
    gl.uniform1f(u.uClar, z ? 0 : (st.clarity || 0) / 100);
    gl.uniform1f(u.uClarLod, Math.max(0, Math.log2(Math.max(s.w, s.h) / 96)));
    const hsl = new Float32Array(24);
    for (let i = 0; i < 8; i++) { hsl[i * 3] = z ? 0 : st.hsl.hue[i] / 100; hsl[i * 3 + 1] = z ? 0 : st.hsl.sat[i] / 100; hsl[i * 3 + 2] = z ? 0 : st.hsl.lum[i] / 100; }
    gl.uniform3fv(u.uHsl, hsl);
    gl.uniform3f(u.uBg, ...(o.bg || [0.102, 0.102, 0.106]));
    // local masks
    const masks = before ? [] : (st.masks || []).filter((m) => m.enabled !== false && (m.kind === 'luminance' || this.localTex.has(m.id))).slice(0, 8);
    const LA = new Float32Array(32), LB = new Float32Array(32), LC = new Float32Array(32), LR = new Float32Array(32), LQ = new Float32Array(32);
    let show = -1;
    masks.forEach((m, i) => {
      const a = m.adj || {};
      LA.set([(a.exposure || 0), (a.highlights || 0) / 100, (a.shadows || 0) / 100, (a.contrast || 0) / 100], i * 4);
      LB.set([(a.temp || 0) / 100, (a.tint || 0) / 100, (a.saturation || 0) / 100, m.invert ? 1 : 0], i * 4);
      LC[i * 4] = (a.clarity || 0) / 100;
      const lum = m.kind === 'luminance', r = m.range;
      if (lum || (r && r.on)) {
        const f = r?.feather ?? 30;   // older masks: one feather for both sides
        LR.set([lum ? 2 : 1, (r?.lo ?? 0) / 100, (r?.hi ?? 100) / 100, 0], i * 4);
        LQ.set([(r?.fadeLo ?? f * 0.3) / 100, (r?.fadeHi ?? f * 0.3) / 100, 0, 0], i * 4);
      }
      this.bindTex(3 + i, lum ? this.curveTex : this.localTex.get(m.id), u['uLM' + i]);
      if (o.showLocal && o.showLocal === m.id) show = i;
    });
    for (let i = masks.length; i < 8; i++) this.bindTex(3 + i, this.curveTex, u['uLM' + i]);
    gl.uniform4fv(u.uLA, LA); gl.uniform4fv(u.uLB, LB); gl.uniform4fv(u.uLC, LC); gl.uniform4fv(u.uLR, LR); gl.uniform4fv(u.uLQ, LQ);
    gl.uniform1i(u.uLN, masks.length); gl.uniform1i(u.uLShow, show);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // Render to the visible canvas.
  render(o) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.SCISSOR_TEST);
    const target = { w: this.canvas.width, h: this.canvas.height };
    if (o.split != null) {
      this.draw({ ...o, target, before: false });
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, Math.round(o.split * target.w), target.h);
      this.draw({ ...o, target, before: true });
      gl.disable(gl.SCISSOR_TEST);
    } else this.draw({ ...o, target });
  }

  // Render off-screen in horizontal strips and read the pixels back (top row first).
  //  bits 8 -> Uint8Array RGBA, bits 16 -> Uint16Array RGBA
  renderOffscreen(o, W, H, bits = 8, onProgress) {
    const gl = this.gl;
    const strip = Math.max(1, Math.min(H, Math.floor(16e6 / W)));
    const fb = gl.createFramebuffer();
    const internal = bits === 16 ? gl.RGBA32F : gl.RGBA8;
    const type = bits === 16 ? gl.FLOAT : gl.UNSIGNED_BYTE;
    const tex = this.tex(W, strip, internal, gl.RGBA, type, null, gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('GPU cannot render this size');
    const out = bits === 16 ? new Uint16Array(W * H * 4) : new Uint8Array(W * H * 4);
    const tmp = bits === 16 ? new Float32Array(W * strip * 4) : new Uint8Array(W * strip * 4);
    for (let top = 0; top < H; top += strip) {
      const h = Math.min(strip, H - top);
      gl.viewport(0, 0, W, h);
      this.draw({ ...o, target: { w: W, h }, imgRect: { x: 0, y: -top, w: W, h: H } });
      gl.readPixels(0, 0, W, h, gl.RGBA, type, tmp);
      for (let r = 0; r < h; r++) {
        const srcRow = (h - 1 - r) * W * 4, dstRow = (top + r) * W * 4;
        if (bits === 16) { for (let i = 0; i < W * 4; i++) out[dstRow + i] = Math.round(Math.min(1, Math.max(0, tmp[srcRow + i])) * 65535); }
        else out.set(tmp.subarray(srcRow, srcRow + W * 4), dstRow);
      }
      onProgress && onProgress((top + h) / H);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb); gl.deleteTexture(tex);
    return out;
  }

  // RGB histogram of the current look (small off-screen render).
  histogram(o) {
    const W = 256, H = 170;
    const px = this.renderOffscreen({ ...o, before: false, showMask: false, showLocal: null }, W, H, 8);
    const hr = new Uint32Array(64), hg = new Uint32Array(64), hb = new Uint32Array(64);
    let hi = 0, lo = 0;
    for (let i = 0; i < px.length; i += 4) {
      hr[px[i] >> 2]++; hg[px[i + 1] >> 2]++; hb[px[i + 2] >> 2]++;
      if (Math.min(px[i], px[i + 1], px[i + 2]) >= 255) hi++; else if (Math.max(px[i], px[i + 1], px[i + 2]) === 0) lo++;
    }
    const n = px.length / 4;
    return { r: hr, g: hg, b: hb, clipHi: hi / n, clipLo: lo / n };
  }

  // Read a few preview pixels (linear) for the white-balance dropper.
  samplePreview(sx, sy) {
    const s = this.src.preview; if (!s) return null;
    const x = Math.min(s.w - 1, Math.max(0, Math.round(sx * s.w))), y = Math.min(s.h - 1, Math.max(0, Math.round(sy * s.h)));
    let acc = [0, 0, 0], n = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = Math.min(s.w - 1, Math.max(0, x + dx)), yy = Math.min(s.h - 1, Math.max(0, y + dy));
      const i = (yy * s.w + xx) * 4;
      acc[0] += half2float(s.px[i]); acc[1] += half2float(s.px[i + 1]); acc[2] += half2float(s.px[i + 2]); n++;
    }
    return acc.map((v) => v / n);
  }
}
