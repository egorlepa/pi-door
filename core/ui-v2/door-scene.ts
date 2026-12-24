/**
 * The draft screen door, ray traced in one fragment shader.
 *
 * World units: the doorway is 1 wide and 2 high, the floor line is y = 0, the wall is z = 0 and the viewer is at
 * positive z. One lamp stands in the room behind the wall. Everything visible (the beam on the floor, its penumbra,
 * the glow in the air, the glint on the handle, the lit dust) follows from the lamp, the doorway and the leaf angle.
 * The canvas lies over the page. Its pixels are valid premultiplied colours: light is written with the alpha it needs,
 * because macOS drops colour that has none. Without hardware WebGL2 the plain CSS door in workspace.html is shown.
 */

const WORLD = `#version 300 es
precision highp float;
uniform vec3 uCam;
uniform vec4 uLeaf; // cos, sin of the door angle, lever angle, angle
uniform float uTime;
const float DH = 2.0, T = 0.045, LZ = -3.0;
const vec2 HINGE = vec2(-0.5, 0.0), LX = vec2(-0.3, 1.1), LY = vec2(0.3, 2.5);
const vec3 LAMP = vec3(0.4, 1.4, LZ);

float overlap(float a, float b, vec2 l) { return clamp((min(b, l.y) - max(a, l.x)) / (l.y - l.x), 0.0, 1.0); }

/* Exact visible share of the lamp from P: the doorway and the leaf edge are projected onto the lamp plane. */
float lampShare(vec3 P) {
  if (P.z <= 0.001) return 1.0;
  float depth = P.z - LZ, k = depth / P.z;
  vec2 edge = HINGE + uLeaf.xy, q = P.xz - HINGE;
  float dz = P.z - edge.y;
  float outer = q.y * uLeaf.x - q.x * uLeaf.y;
  float cut = dz > 0.001 ? P.x + (edge.x - P.x) * depth / dz : (outer > 0.0 ? 1e3 : -1e3);
  float across = overlap(max(P.x + (-0.5 - P.x) * k, cut), P.x + (0.5 - P.x) * k, LX);
  return across * overlap(P.y - P.y * k, P.y + (DH - P.y) * k, LY);
}
float lampAt(vec3 P) { vec3 d = LAMP - P; return lampShare(P) * 9.0 / dot(d, d); }
/* Forward scattering: air glows most where the light comes towards the viewer. */
float phase(vec3 P, vec3 view) {
  const float g = 0.62;
  float k = 1.0 + g * g - 2.0 * g * dot(normalize(P - LAMP), -view);
  return (1.0 - g * g) / (k * sqrt(k));
}
`;

const SCENE_VS = `#version 300 es
void main() { gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0); }`;

const SCENE_FS = `${WORLD}
uniform vec4 uView; // canvas size in units (x, y), units below the floor line, units per pixel
uniform vec4 uShot; // zoom, exposure, samples per pixel, air steps per sample (three times as many where one sample is enough)
out vec4 color;

vec3 lin(float r, float g, float b) { return pow(vec3(r, g, b) / 255.0, vec3(2.2)); }
/* Overexposed light turns white instead of clipping to cyan. */
vec3 srgb(vec3 c) { c += max(max(c.r, max(c.g, c.b)) - 1.0, 0.0) * 0.7; return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
float sdBox(vec2 p, vec2 b) { vec2 d = abs(p) - b; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }
float sdCapsule(vec3 p, vec3 b, float r) { return length(p - b * clamp(dot(p, b) / dot(b, b), 0.0, 1.0)) - r; }
float smin(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }

vec3 light() { return lin(124.0, 192.0, 236.0); }

/* Light the lit patch of floor throws back at the wall, the frame and the front of the leaf. */
vec3 bounce(vec3 P, vec3 N) {
  vec2 edge = HINGE + uLeaf.xy;
  float gap = clamp(0.5 - edge.x, 0.0, 1.0);
  vec3 d = vec3(mix(edge.x, 0.5, 0.6) + 0.12, 0.0, 0.5 * edge.y + 0.7) - P;
  return light() * gap * 0.16 * max(dot(N, normalize(d)) * 0.85 + 0.15, 0.0) / (dot(d, d) + 0.25);
}

/* The room behind the wall, seen from the threshold point P along d. */
vec3 room(vec3 P, vec3 d) {
  float s = (LZ - P.z) / d.z;
  vec3 Q = P + d * s;
  float core = exp(-dot((Q.xy - LAMP.xy) * vec2(0.75, 0.6), (Q.xy - LAMP.xy) * vec2(0.75, 0.6)));
  vec3 low = lin(17.0, 119.0, 187.0), high = light();
  vec3 c = mix(low, high, smoothstep(-0.6, 1.5, Q.y));
  if (Q.y < 0.0) {
    vec3 F = P + d * (-P.y / d.y);
    float glare = exp(-pow((F.x - LAMP.x) * 1.4, 2.0)) * smoothstep(LZ, 0.0, F.z);
    /* Mist hides where the floor meets the far wall. */
    c = mix(mix(low * 0.7, high, 0.2 + 0.7 * glare), c, smoothstep(-1.2, LZ, F.z));
  }
  return mix(c, vec3(0.80, 0.92, 1.0), 0.9 * core * core);
}

/* Two raised panels: returns the surface tilt, and the groove depth in z. */
vec3 panels(vec2 q) {
  vec2 c = q.y < 0.97 ? vec2(0.5, 0.53) : vec2(0.5, 1.46), b = q.y < 0.97 ? vec2(0.345, 0.37) : vec2(0.345, 0.4);
  vec2 p = q - c, a = abs(p) - b;
  float d = sdBox(p, b);
  vec2 g = a.x > a.y ? vec2(sign(p.x), 0.0) : vec2(0.0, sign(p.y));
  float down = smoothstep(0.004, -0.004, d) * smoothstep(-0.03, -0.022, d);
  float up = smoothstep(-0.042, -0.05, d) * smoothstep(-0.1, -0.092, d);
  return vec3(g * (up * 0.45 - down * 0.9), smoothstep(0.004, -0.006, d) * smoothstep(-0.056, -0.034, d));
}

const vec3 GRIP = vec3(0.905, 0.98, 0.0);
/* Lever handle and lock cylinder, mirrored on both faces of the leaf. */
float handle(vec3 p) {
  p -= GRIP;
  if (p.z < -0.5 * T) p.z = -T - p.z;
  vec2 lever = vec2(-cos(uLeaf.z), -sin(uLeaf.z));
  float rose = max(length(p.xy) - 0.04, abs(p.z - 0.006) - 0.008) - 0.003;
  float neck = sdCapsule(p, vec3(0.0, 0.0, 0.062), 0.0135);
  vec3 q = p - vec3(0.0, 0.0, 0.062);
  float bar = sdCapsule(vec3(q.xy, q.z * 1.25), vec3(lever * 0.18, 0.0), 0.0165);
  vec2 k = p.xy + vec2(0.0, 0.14);
  float lock = max(length(k) - 0.025, abs(p.z - 0.005) - 0.006) - 0.002;
  lock = max(lock, -max(sdBox(k, vec2(0.004, 0.013)), 0.002 - p.z));
  return min(min(rose, lock), smin(neck, bar, 0.02));
}
vec3 handleNormal(vec3 p) {
  const vec2 e = vec2(0.0015, -0.0015);
  return normalize(e.xyy * handle(p + e.xyy) + e.yyx * handle(p + e.yyx) + e.yxy * handle(p + e.yxy) + e.xxx * handle(p + e.xxx));
}

vec3 toLeaf(vec3 v) { return vec3(v.x * uLeaf.x + v.z * uLeaf.y, v.y, v.z * uLeaf.x - v.x * uLeaf.y); }
vec3 toWorld(vec3 v) { return vec3(v.x * uLeaf.x - v.z * uLeaf.y, v.y, v.x * uLeaf.y + v.z * uLeaf.x); }

vec2 slab(vec3 o, vec3 d, vec3 lo, vec3 hi, out vec3 axis) {
  vec3 a = (lo - o) / d, b = (hi - o) / d, n = min(a, b), f = max(a, b);
  float t0 = max(max(n.x, n.y), n.z);
  axis = step(vec3(t0), n) * -sign(d);
  return vec2(t0, min(min(f.x, f.y), f.z));
}

const vec3 KEY = vec3(-0.42, 0.62, 0.66);

vec3 shadeLeaf(vec3 q, vec3 axis, vec3 W) {
  vec3 base = lin(58.0, 59.0, 61.0), n = axis;
  if (abs(axis.x) > 0.5) {
    /* The narrow edge facing the slit catches light from the jamb. */
    float open = smoothstep(0.0, 0.25, uLeaf.w);
    vec3 c = base * 0.6 + light() * open * mix(0.42, 0.12, smoothstep(-T, 0.0, q.z));
    float latch = step(sdBox(vec2(q.y - GRIP.y, q.z + 0.5 * T), vec2(0.075, 0.012)), 0.0);
    return mix(c, c * 0.45 + 0.02, latch);
  }
  vec3 relief = panels(q.xy);
  n = normalize(vec3(relief.xy, 1.0) * vec3(1.0, 1.0, axis.z));
  vec3 N = toWorld(n);
  float ao = 1.0 - 0.45 * relief.z;
  ao *= 0.72 + 0.28 * smoothstep(0.0, 0.12, q.x);
  /* Contact shadow of the handle. */
  vec2 h = q.xy - GRIP.xy + vec2(-0.004, 0.026), lever = vec2(-cos(uLeaf.z), -sin(uLeaf.z)) * 0.18;
  float reach = length(h - lever * clamp(dot(h, lever) / dot(lever, lever), 0.0, 1.0));
  ao *= 1.0 - 0.5 * smoothstep(0.055, 0.008, reach);
  float grain = 0.97 + 0.06 * hash(floor(vec2(q.x * 260.0, q.y * 9.0)));
  vec3 c = base * grain * ao * (0.3 + 0.62 * max(dot(N, KEY), 0.0));
  c += bounce(W, N) * 0.5 * ao;
  if (axis.z < 0.0) c += light() * base * 9.0 * lampAt(W) * max(dot(N, normalize(LAMP - W)), 0.0) * ao;
  return c;
}

vec3 shadeHandle(vec3 q, vec3 dir, vec3 W) {
  vec3 n = handleNormal(q), N = toWorld(n), R = reflect(normalize(dir), n), RW = toWorld(R);
  float sky = smoothstep(-0.15, 0.9, RW.y), strip = smoothstep(0.80, 0.97, dot(RW, normalize(vec3(-0.35, 0.72, 0.6))));
  vec3 c = lin(196.0, 198.0, 202.0) * (0.06 + 0.32 * sky + 0.9 * strip);
  /* The bright slit and the lit floor mirrored in the metal. */
  c += light() * uLeaf.y * (0.55 * smoothstep(0.35, 0.95, RW.x) + 0.22 * smoothstep(0.1, 0.9, -RW.y));
  c += bounce(W, N);
  vec2 k = q.xy - GRIP.xy + vec2(0.0, 0.14);
  return c * mix(1.0, 0.08, step(sdBox(k, vec2(0.0045, 0.0135)), 0.0));
}

/* Wall plane: casing with a stepped profile, hinges, the floor line. Alpha 0 leaves the page background. */
vec4 wall(vec2 p) {
  vec2 d2 = vec2(abs(p.x) - 0.5, p.y - DH);
  float d = max(d2.x, d2.y);
  vec3 P = vec3(p, 0.0), glow = bounce(P, vec3(0.0, 0.0, 1.0)) * 0.10;
  if (d < 0.095 && p.y > 0.0) {
    vec2 g = d2.x > d2.y ? vec2(sign(p.x), 0.0) : vec2(0.0, 1.0);
    float tilt = smoothstep(0.012, 0.0, d) * -0.7 + smoothstep(0.05, 0.056, d) * smoothstep(0.068, 0.062, d) * 0.9 + smoothstep(0.083, 0.095, d) * 0.9;
    vec3 N = normalize(vec3(g * tilt, 1.0));
    float mitre = d2.y > 0.0 ? smoothstep(0.0, 0.004, abs(d2.x - d2.y)) * 0.25 + 0.75 : 1.0;
    vec3 c = lin(74.0, 75.0, 77.0) * (0.28 + 0.62 * max(dot(N, KEY), 0.0)) * mitre + bounce(P, N) * 0.8;
    return vec4(c, 1.0);
  }
  float shade = smoothstep(0.17, 0.095, d) * step(0.0, p.y) * 0.35;
  return vec4(glow - lin(30.0, 30.0, 30.0) * shade, 0.0);
}

vec3 floorLight(vec3 P, vec3 d) {
  vec3 L = LAMP - P;
  float board = P.x / 0.3 + 0.5, id = floor(board), fw = fwidth(P.x / 0.3);
  float seam = smoothstep(0.012 + fw, 0.004, abs(fract(board) - 0.5) < 0.5 ? min(fract(board), 1.0 - fract(board)) : 1.0);
  float wood = (0.86 + 0.24 * hash(vec2(id, 3.0))) * (1.0 - 0.38 * seam * clamp(0.05 / max(fw, 0.001), 0.0, 1.0));
  vec3 c = light() * lampAt(P) * max(L.y / length(L), 0.0) * 1.7 * wood;
  /* Varnish: the open part of the doorway mirrored in the floor, blurrier with distance. */
  vec3 r = vec3(d.x, -d.y, d.z);
  vec3 Q = P + r * (P.z / -r.z);
  float rough = 0.03 + 0.10 * P.z;
  vec2 a = P.xz - HINGE, b = Q.xz - HINGE;
  float wa = a.y * uLeaf.x - a.x * uLeaf.y, wb = b.y * uLeaf.x - b.x * uLeaf.y;
  float u = mix(dot(a, uLeaf.xy), dot(b, uLeaf.xy), clamp(wa / (wa - wb), 0.0, 1.0));
  float clear = wa > 0.0 ? smoothstep(1.0 - rough, 1.0 + rough, u) : 1.0;
  clear *= smoothstep(0.5 + rough, 0.5 - rough, abs(Q.x)) * smoothstep(DH + rough, DH - rough, Q.y);
  float fresnel = 0.03 + 0.97 * pow(1.0 - abs(normalize(d).y), 5.0);
  clear *= smoothstep(0.0, 0.2, 1.0 - uLeaf.x);
  c += mix(room(Q, r), light(), 0.6) * clear * fresnel * 0.34 * wood;
  /* Light under the closed door. */
  float shut = 1.0 - smoothstep(0.0, 0.12, uLeaf.w);
  c += light() * shut * 0.5 * exp(-P.z * 7.0) * smoothstep(0.52, 0.42, abs(P.x));
  return c;
}

float haze(vec3 P) {
  vec3 q = P * vec3(2.1, 1.7, 1.6) + vec3(uTime * 0.05, -uTime * 0.09, uTime * 0.07);
  float n = sin(q.x + 1.3 * sin(q.y * 1.7 + q.z)) * sin(q.y * 1.3 + 1.1 * sin(q.z * 1.4 - q.x));
  q = q.yzx * 2.3 + 4.1;
  n += 0.5 * sin(q.x + sin(q.y)) * sin(q.y + sin(q.z));
  return 1.0 + 0.42 * n;
}

vec4 trace(vec2 p, int steps, float jitter) {
  p = (p - vec2(0.0, 1.0)) / uShot.x + vec2(0.0, 1.0);
  vec3 d = vec3(p, 0.0) - uCam, view = normalize(d);
  float t = 1.0;
  vec3 c = vec3(0.0);
  float a = 0.0;

  if (p.y < 0.0) {
    t = uCam.y / (uCam.y - p.y);
    c = floorLight(uCam + d * t, d);
  } else if (abs(p.x) < 0.5 && p.y < DH) {
    vec3 P = vec3(p, 0.0), Q = P + d * (0.32 / -d.z);
    a = 1.0;
    /* The shut leaf lies exactly in this plane: step back, or rounding decides which of the two is seen. */
    t = 1.003;
    if (abs(Q.x) > 0.5) c = light() * mix(0.95, 0.5, (0.5 - abs(p.x)) / max(abs(Q.x - p.x), 0.001));
    else if (Q.y > DH) c = light() * 0.55;
    else if (Q.y < 0.0) c = light() * 0.62;
    else c = room(Q, d);
  } else {
    vec4 w = wall(p);
    c = w.rgb; a = w.a;
  }

  /* The leaf and its handle. */
  vec3 o = toLeaf(uCam - vec3(HINGE.x, 0.0, HINGE.y)), r = toLeaf(d), axis, unused;
  vec2 hit = slab(o, r, vec3(-0.002, 0.009, -T), vec3(0.996, DH - 0.004, 0.0), axis);
  if (hit.x < hit.y && hit.x < t) {
    t = hit.x; a = 1.0;
    c = shadeLeaf(o + r * t, axis, uCam + d * t);
  }
  vec2 near = slab(o, r, GRIP + vec3(-0.22, -0.2, -T - 0.09), GRIP + vec3(0.06, 0.06, 0.09), unused);
  if (near.x < near.y && near.x < t) {
    float s = near.x, len = length(r);
    for (int i = 0; i < 40 && s < min(near.y, t); i++) {
      float h = handle(o + r * s);
      if (h < 0.0006) { t = s; a = 1.0; c = shadeHandle(o + r * s, r, uCam + d * s); break; }
      s += h / len;
    }
  }
  /* Hinge knuckles stand proud of the frame. */
  float hy = min(min(abs(p.y - 0.26), abs(p.y - 1.0)), abs(p.y - 1.74)), hx = (p.x + 0.503) / 0.017;
  if (hy < 0.055 && abs(hx) < 1.0) {
    c = lin(150.0, 152.0, 156.0) * (0.12 + 0.55 * pow(max(1.0 - abs(hx + 0.35), 0.0), 2.0)) * (0.55 + 0.45 * smoothstep(0.0, 0.004, abs(hy - 0.018)));
    a = 1.0;
  }

  /* Air between the viewer and the surface, denser steps near the doorway. */
  float far = uCam.z * (1.0 - t), sum = 0.0, prev = 0.0;
  const float DEPTH = 3.6;
  for (int i = 0; i < steps; i++) {
    float s = (float(i) + jitter) / float(steps), z = s * s * DEPTH;
    float dz = 2.0 * s * DEPTH / float(steps);
    if (z < far) continue;
    vec3 P = uCam + d * (1.0 - z / uCam.z);
    if (P.y < 0.0) continue;
    float lamp = lampAt(P);
    /* Most of the room is out of the beam. */
    if (lamp > 0.0) sum += lamp * phase(P, view) * haze(P) * exp(-z * 0.35) * dz;
  }
  c = c * uShot.y + light() * sum * 0.0125 * uShot.y;
  return vec4(c, a);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x * uView.w - 0.5 * uView.x, gl_FragCoord.y * uView.w - uView.z);
  float noise = ign(gl_FragCoord.xy);
  vec3 page = lin(30.0, 30.0, 30.0), pageOut = vec3(30.0 / 255.0);
  vec2 border = vec2(0.5 * uView.x - abs(p.x), min(p.y + uView.z, uView.y - uView.z - p.y));
  float fade = smoothstep(0.0, 0.9, border.x) * smoothstep(0.0, p.y < 0.0 ? 1.7 : 0.3, border.y);

  vec2 door = (p - vec2(0.0, 1.0)) / uShot.x + vec2(0.0, 1.0);
  bool detailed = door.x > -1.5 && door.x < 0.66 && door.y > -0.45 && door.y < 2.35;
  int n = detailed ? int(uShot.z) : 1;
  vec3 sum = vec3(0.0);
  float cover = 0.0;
  for (int i = 0; i < n; i++) {
    vec2 o = n == 1 ? vec2(0.0) : n == 2 ? vec2(0.25, 0.25) * (i == 0 ? 1.0 : -1.0)
      : vec2(i == 0 ? -0.125 : i == 1 ? 0.375 : i == 2 ? -0.375 : 0.125, i == 0 ? -0.375 : i == 1 ? -0.125 : i == 2 ? 0.125 : 0.375);
    vec4 s = trace(p + o * uView.w, n == 1 ? int(uShot.w * 3.0) : int(uShot.w), fract(noise + float(i) * 0.618));
    sum += srgb(s.a > 0.5 ? s.rgb : page + s.rgb * fade);
    cover += step(0.5, s.a);
  }
  vec3 c = sum / float(n);
  cover /= float(n);
  /* Floor line, interrupted by the doorway and by whatever stands in front of it. */
  float line = smoothstep(1.0, 0.0, abs(p.y / uView.w - 0.5)) * step(0.595, abs(p.x)) * smoothstep(3.4, 1.4, abs(p.x));
  c = min(c + vec3(0.24) * line * (1.0 - cover) * smoothstep(1.12, 1.0, uShot.x), 1.0);
  /* Dither against banding, but not where the page shows through untouched. */
  vec3 off = abs(c - pageOut);
  c += (noise - 0.5) / 255.0 * max(cover, smoothstep(0.0, 1.5 / 255.0, max(off.r, max(off.g, off.b))));
  /* The least alpha that turns the page into c: light over the page, shade under it. */
  vec3 need = max((c - pageOut) / (1.0 - pageOut), (pageOut - c) / pageOut);
  float a = clamp(max(cover, max(need.r, max(need.g, need.b))), 0.0, 1.0);
  color = vec4(clamp(c - pageOut * (1.0 - a), 0.0, a), a);
}`;

/* Dust: each mote is lit by the same lamp test, so it flares up only inside the beam. */
const DUST_VS = `${WORLD}
uniform vec4 uView;
uniform vec4 uShot;
out float glow;
float rnd(float n) { return fract(sin(n * 127.1) * 43758.5453); }
void main() {
  float i = float(gl_VertexID), life = uTime * (0.012 + 0.02 * rnd(i + 0.5));
  vec3 P = vec3(fract(rnd(i) + life * 0.6), fract(rnd(i + 7.0) + life * (rnd(i + 2.0) - 0.35)), fract(rnd(i + 13.0) + life * 0.5));
  vec3 rim = smoothstep(vec3(0.0), vec3(0.12), P) * smoothstep(vec3(1.0), vec3(0.88), P);
  P = vec3(-1.0, 0.02, 0.08) + P * vec3(2.9, 2.1, 3.0);
  P.xy += 0.05 * vec2(sin(uTime * 0.5 + i), cos(uTime * 0.37 + i * 1.7));
  vec3 d = P - uCam;
  vec2 a = uCam.xz - HINGE, b = P.xz - HINGE;
  float wa = a.y * uLeaf.x - a.x * uLeaf.y, wb = b.y * uLeaf.x - b.x * uLeaf.y;
  float u = mix(dot(a, uLeaf.xy), dot(b, uLeaf.xy), clamp(wa / (wa - wb), 0.0, 1.0));
  float hidden = wa * wb < 0.0 && u > 0.0 && u < 1.0 ? 0.0 : 1.0;
  vec2 p = uCam.xy + d.xy * uCam.z / (uCam.z - P.z);
  p = (p - vec2(0.0, 1.0)) * uShot.x + vec2(0.0, 1.0);
  float size = (0.013 + 0.024 * pow(rnd(i + 31.0), 4.0)) * uCam.z / (uCam.z - P.z);
  float twinkle = 0.6 + 0.4 * sin(uTime * (0.6 + rnd(i + 5.0)) + i * 2.4);
  glow = hidden * rim.x * rim.y * rim.z * twinkle * lampAt(P) * phase(P, normalize(d)) * 0.22 * (0.012 / size) * uShot.y;
  gl_PointSize = max(size / uView.w * uShot.x, 1.5);
  gl_Position = vec4(p.x / (0.5 * uView.x), (p.y + uView.z) / uView.y * 2.0 - 1.0, 0.0, 1.0);
}`;
const DUST_FS = `#version 300 es
precision mediump float;
in float glow;
out vec4 color;
void main() {
  float r = length(gl_PointCoord - 0.5) * 2.0;
  color = vec4(0.72, 0.88, 1.0, 1.0) * min(glow * smoothstep(1.0, 0.1, r), 1.0);
}`;

const DUST_COUNT = 150;
const RAD = Math.PI / 180;
const NO_GPU = "no hardware WebGL2";
const ABOVE = 46;
const BELOW = 300;
const UNIFORMS = ["uCam", "uLeaf", "uTime", "uView", "uShot"] as const;
type Program = { program: WebGLProgram; at: Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null> };

/** Damped spring, stepped finely enough to stay stable on slow frames. */
class Spring {
  velocity = 0;
  constructor(public value: number, public target = value) {}
  step(dt: number, speed: number, damping: number): void {
    const n = Math.max(1, Math.ceil(dt / 0.008));
    for (let i = 0; i < n; i++) {
      this.velocity += (speed * speed * (this.target - this.value) - 2 * damping * speed * this.velocity) * (dt / n);
      this.value += this.velocity * (dt / n);
    }
  }
  snap(): void { this.value = this.target; this.velocity = 0; }
  get resting(): boolean { return Math.abs(this.target - this.value) < 0.002 && Math.abs(this.velocity) < 0.004; }
}

type Draft = { program: WebGLProgram; shaders: WebGLShader[] };

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): Draft {
  const program = gl.createProgram();
  const shaders = ([[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const).map(([type, source]) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    return shader;
  });
  gl.linkProgram(program);
  return { program, shaders };
}

/** Asking for the result waits for the compiler, so do it only when the compiler is done. */
function finish(gl: WebGL2RenderingContext, { program, shaders }: Draft): Program {
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error([...shaders.map((shader) => gl.getShaderInfoLog(shader)), gl.getProgramInfoLog(program)].filter(Boolean).join("\n") || "shader link failed");
  }
  return { program, at: Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])) as Program["at"] };
}

export function mountDoorScene(stage: HTMLElement): void {
  const host = stage.querySelector<HTMLElement>(".door-scene");
  if (!host) return;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const canvas = document.createElement("canvas");
  canvas.className = "door-canvas";

  let gl: WebGL2RenderingContext | null = null;
  let scene: Program | undefined;
  let dust: Program | undefined;
  let failed = false;
  let starting = false;
  let visible = false;
  let frame = 0;
  let last = 0;
  let clock = 0;
  let intro = 0;
  let awakeUntil = 0;
  let pace = 1;
  let economy = 0;
  let slowFrames = 0;
  let livelyUntil = 0;
  let pointer: { x: number } | undefined;
  let pull = 0;
  let unit = 100;
  let ratio = 1;
  let dense = false;
  let samples = 4;
  let airSteps = 16;
  const angle = new Spring(0);
  const lever = new Spring(0);
  const zoom = new Spring(1);
  const exposure = new Spring(1);
  const moving = [angle, lever, zoom, exposure];

  function fail(error: unknown): void {
    failed = true;
    gl = null;
    canvas.remove();
    host!.classList.add("is-plain");
    if (error instanceof Error && error.message !== NO_GPU) console.warn("door scene:", error.message);
  }

  /** Compiles in the background and calls `ready`. Until then the place of the door is empty. */
  function init(ready: () => void): void {
    if (failed || starting) return;
    if (gl) { ready(); return; }
    try {
      const context = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, premultipliedAlpha: true, failIfMajorPerformanceCaveat: true });
      /* Some browsers hand out a CPU renderer in spite of the caveat flag. */
      const info = context?.getExtension("WEBGL_debug_renderer_info");
      const renderer = String(context?.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : context.RENDERER) ?? "");
      if (!context || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer)) throw new Error(NO_GPU);
      const parallel = context.getExtension("KHR_parallel_shader_compile");
      const drafts = [compile(context, SCENE_VS, SCENE_FS), compile(context, DUST_VS, DUST_FS)] as const;
      starting = true;
      const poll = () => {
        if (parallel && !context.isContextLost() && drafts.some(({ program }) => !context.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR))) {
          requestAnimationFrame(poll);
          return;
        }
        starting = false;
        if (context.isContextLost()) return;
        try {
          scene = finish(context, drafts[0]);
          dust = finish(context, drafts[1]);
          gl = context;
          host!.append(canvas);
        } catch (error) { fail(error); return; }
        ready();
      };
      requestAnimationFrame(poll);
    } catch (error) { fail(error); }
  }

  function resize(): void {
    const height = host!.clientHeight;
    if (!height || !gl) return;
    const cssW = Math.min(stage.clientWidth, 1120);
    const cssH = height + ABOVE + BELOW;
    /* A dense screen gets its full resolution on a laptop, and half the work on the air per pixel.
       A slow GPU first loses samples, then pixels; a dense screen can spare both at once. */
    ratio = Math.min(devicePixelRatio || 1, 2, Math.sqrt(2.7e6 / (cssW * cssH)));
    dense = ratio >= 1.5;
    samples = economy ? 2 : 4;
    airSteps = dense && !economy ? 5 : 10;
    if (economy > (dense ? 0 : 1)) ratio *= 0.7;
    unit = height * 0.457;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    canvas.style.bottom = `${-BELOW}px`;
    canvas.width = Math.round(cssW * ratio);
    canvas.height = Math.round(cssH * ratio);
  }

  function draw(): void {
    if (!gl || !scene || !dust || gl.isContextLost()) return;
    const sway = reduced.matches ? 0 : Math.sin(clock * 0.55) * 0.012 * Math.min(1, Math.max(0, angle.value) * 2);
    const theta = Math.max(0, angle.value + sway);
    const px = 1 / (unit * ratio);
    gl.viewport(0, 0, canvas.width, canvas.height);
    for (const pass of [scene, dust]) {
      gl.useProgram(pass.program);
      gl.uniform3f(pass.at.uCam, 0, 1.15, 6);
      gl.uniform4f(pass.at.uLeaf, Math.cos(theta), Math.sin(theta), Math.max(-0.1, lever.value), theta);
      gl.uniform1f(pass.at.uTime, clock + 40);
      gl.uniform4f(pass.at.uView, canvas.width * px, canvas.height * px, BELOW / unit, px);
      gl.uniform4f(pass.at.uShot, zoom.value, exposure.value, samples, airSteps);
      if (pass === scene) {
        gl.disable(gl.BLEND);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } else {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.POINTS, 0, DUST_COUNT);
      }
    }
  }

  /** The door follows the draft: ajar, wider while a message is being written, flung open when a session starts. */
  function aim(): number {
    const creating = stage.hasAttribute("data-creating");
    const length = stage.querySelector<HTMLTextAreaElement>(".prompt-input")?.value.length ?? 0;
    const opened = intro > 0.55;
    /* The pointer pulls the free edge of the leaf: left opens the door wider, right pushes it to. It drags on a
       slack leash, so darting between neighbouring tiles leaves the door still. */
    if (pointer) {
      const box = stage.getBoundingClientRect();
      const at = Math.max(-0.5, Math.min(0.5, (pointer.x - box.left) / box.width - 0.5));
      const slack = Math.min(0.3, 150 / box.width);
      pull = Math.max(at - slack, Math.min(at + slack, pull));
    }
    const ajar = length ? 56 + 16 * (1 - Math.exp(-length / 90)) : 40;
    angle.target = !opened ? 0 : (creating ? 112 : ajar - pull * 38) * RAD;
    lever.target = intro > 0.2 && intro < 0.95 ? 0.62 : 0;
    zoom.target = creating ? 1.18 : 1;
    exposure.target = creating ? 1.5 : stage.hasAttribute("data-sent") ? 1.7 : 1;
    return creating ? 6 : 2.7;
  }

  function tick(now: number): void {
    frame = 0;
    if (!visible) return;
    const elapsed = last ? (now - last) / 1000 : 0.016;
    const busy = intro < 1 || now < livelyUntil || moving.some((s) => !s.resting);
    /* Settled: dust and haze need no more than 30 frames a second. */
    if (!busy && elapsed < 0.03) { frame = requestAnimationFrame(tick); return; }
    last = now;
    const dt = Math.min(elapsed, 0.05);
    /* A slow GPU gets fewer pixels, but only once the door is at rest: a switch in mid-motion is a visible jump. */
    if (busy) slowFrames = elapsed > 0.024 ? slowFrames + 1 : Math.max(0, slowFrames - 1);
    else {
      if (slowFrames > 20 && economy < (dense ? 1 : 2)) { economy++; resize(); }
      slowFrames = 0;
    }
    intro += dt;
    const speed = aim();
    angle.step(dt, speed, 0.72);
    lever.step(dt, 17, 0.6);
    zoom.step(dt, 5, 1);
    exposure.step(dt, 5, 1);
    /* Without input the air slows to a stop and the loop ends. */
    pace += ((now < awakeUntil ? 1 : 0) - pace) * Math.min(1, dt * 1.6);
    clock += dt * pace;
    draw();
    if (busy || pace > 0.01) frame = requestAnimationFrame(tick);
    else last = 0;
  }

  function wake(): void {
    if (!visible || !gl) return;
    if (reduced.matches) {
      intro = 1;
      aim();
      for (const spring of moving) spring.snap();
      draw();
      return;
    }
    awakeUntil = performance.now() + 15_000;
    if (!frame) { last = 0; frame = requestAnimationFrame(tick); }
  }

  function show(next: boolean): void {
    if (next === visible) return;
    visible = next;
    if (next) init(open);
  }

  function open(): void {
    if (!visible) return;
    intro = 0;
    for (const spring of [angle, lever]) { spring.value = 0; spring.velocity = 0; }
    zoom.value = exposure.value = 1;
    zoom.velocity = exposure.velocity = 0;
    resize();
    draw();
    host!.classList.add("is-live");
    wake();
  }

  new IntersectionObserver((entries) => show(entries[entries.length - 1]!.isIntersecting)).observe(host);
  new ResizeObserver(() => { if (visible && gl) { resize(); draw(); wake(); } }).observe(stage);
  new MutationObserver(wake).observe(stage, { attributes: true, attributeFilter: ["data-creating", "data-sent"] });
  stage.addEventListener("input", wake);
  stage.addEventListener("focusin", wake);
  /* Only remember the position here; the next frame reads it once, however often the mouse reports. */
  window.addEventListener("pointermove", (event) => {
    if (!visible || event.pointerType !== "mouse" || reduced.matches) return;
    pointer = { x: event.clientX };
    livelyUntil = performance.now() + 400;
    wake();
  }, { passive: true });
  reduced.addEventListener("change", wake);
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    host.classList.remove("is-live");
    gl = null;
  });
  canvas.addEventListener("webglcontextrestored", () => { if (visible) init(open); });
}
