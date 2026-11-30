import { useEffect, useRef, useState } from "react";
import { Sphere, type SphereMode } from "../ui/Sphere";
import { CORE_PARAMS, lerpParams, type ChiefState, type CoreParams } from "./state";

/**
 * Ядро Шефа: жидкий хром (raymarching SDF) с иридесцентной кромкой, отражающий «световой коридор» —
 * вертикальные белые линии и кольцо горизонта, как в референсах (гравюра с аркой, хромовая лента, лазерный коридор).
 * Без зависимостей: один fragment-шейдер WebGL1. Состояние меняет материал плавно (лерп параметров ~1 с).
 * Рисуем только когда видно (IntersectionObserver, скрытая вкладка — пауза). prefers-reduced-motion — статичный кадр.
 * Нет WebGL — откат на canvas 2D (точечная сфера).
 */

const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `
precision highp float;
uniform vec2 uRes; uniform float uTime; uniform float uAmp; uniform float uFreq; uniform float uBlobs; uniform float uOrbit;
uniform float uGlow; uniform float uIri; uniform vec3 uTint; uniform float uDark; uniform vec2 uRot; uniform float uPulse;

mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
float smin(float a, float b, float k){ float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0); return mix(b, a, h) - k * h * (1.0 - h); }

float field(vec3 p){
  float t = uTime;
  float d = length(p) - (0.74 + 0.03 * uPulse);
  float w = sin(p.x * uFreq + t * 1.1) * sin(p.y * uFreq * 1.27 - t * 0.9) * sin(p.z * uFreq * 0.93 + t * 0.73);
  w += 0.5 * sin(p.y * uFreq * 2.1 + t * 1.7) * sin(p.x * uFreq * 1.9 - t * 0.6);
  d += w * uAmp;
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float on = clamp(uBlobs - fi, 0.0, 1.0);
    vec3 c = vec3(sin(t * 0.61 + fi * 2.1), cos(t * 0.47 + fi * 1.7) * 0.55, cos(t * 0.71 + fi * 2.9)) * uOrbit * smoothstep(0.0, 1.0, on);
    d = smin(d, length(p - c) - 0.24 * on - 0.0001, 0.42 * on + 0.0001);
  }
  return d;
}

vec3 env(vec3 r){
  float y = r.y;
  float az = atan(r.x, r.z);
  // studio corridor: dark walls, wide softbox above, a lit floor, thin arch verticals and a horizon line
  vec3 c = vec3(0.018, 0.02, 0.026) + vec3(0.07, 0.074, 0.085) * smoothstep(-0.2, 1.0, y);
  c += vec3(0.95, 0.97, 1.0) * smoothstep(0.35, 0.98, y) * 1.05;
  c += vec3(0.55, 0.58, 0.66) * exp(-abs(y + 0.18) * 7.0) * 0.55;
  float strips = pow(abs(sin(az * 3.0)), 260.0) + 0.55 * pow(abs(sin(az * 7.0 + 0.4)), 420.0);
  float soft = pow(abs(sin(az * 3.0)), 14.0) * 0.1;
  c += vec3(0.9, 0.93, 1.0) * (strips * 1.6 + soft) * smoothstep(-0.75, 0.55, y);
  c += vec3(0.85, 0.89, 1.0) * exp(-abs(y + 0.03) * 90.0) * 0.9;
  c += uTint * smoothstep(-1.0, 0.3, -y) * 0.4;
  return c;
}

vec3 normalAt(vec3 p){
  vec2 e = vec2(0.0015, 0.0);
  return normalize(vec3(field(p + e.xyy) - field(p - e.xyy), field(p + e.yxy) - field(p - e.yxy), field(p + e.yyx) - field(p - e.yyx)));
}

void main(){
  vec2 uv = (gl_FragCoord.xy * 2.0 - uRes) / min(uRes.x, uRes.y);
  vec3 ro = vec3(0.0, 0.0, 3.1);
  vec3 rd = normalize(vec3(uv * 0.66, -1.7));
  ro.yz *= rot(uRot.y); rd.yz *= rot(uRot.y);
  ro.xz *= rot(uRot.x); rd.xz *= rot(uRot.x);
  float t = 0.0; float glow = 0.0; bool hit = false;
  for (int i = 0; i < 64; i++) {
    vec3 p = ro + rd * t;
    float d = field(p);
    glow += exp(-max(d, 0.0) * 9.0) * 0.022;
    if (d < 0.0012) { hit = true; break; }
    t += d * 0.82;
    if (t > 6.0) break;
  }
  vec3 col = vec3(0.0); float a = 0.0;
  vec3 halo = mix(vec3(0.78, 0.84, 1.0), vec3(1.0, 0.5, 0.35), clamp(length(uTint) - 0.4, 0.0, 1.0));
  if (hit) {
    vec3 p = ro + rd * t;
    vec3 n = normalAt(p);
    vec3 v = -rd;
    float fres = pow(1.0 - max(dot(n, v), 0.0), 3.0);
    vec3 rf = reflect(rd, n);
    vec3 refl = env(rf);
    // chrome: reflection + clearcoat (sharp key-light highlight) + rim
    float spec = pow(max(dot(rf, normalize(vec3(-0.35, 0.85, 0.45))), 0.0), 70.0);
    col = refl * (0.78 + 0.55 * fres) + vec3(1.0) * spec * 1.6;
    // thin-film iridescence on the rim only, like a rainbow on mercury
    vec3 film = 0.5 + 0.5 * cos(6.2831 * (vec3(0.0, 0.33, 0.67) + fres * 1.6 + dot(n, vec3(0.3, 0.55, 0.2)) * 0.8 + uTime * 0.035));
    col = mix(col, col * (0.55 + film * 1.15) + film * 0.08 * fres, uIri * (0.15 + 0.85 * fres));
    col += halo * fres * 0.22 * uGlow;
    a = 1.0;
  }
  col += halo * glow * uGlow * 0.9;
  a = max(a, clamp(glow * uGlow * 1.6, 0.0, 1.0));
  float l = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(col, vec3(l) * 0.55, uDark);
  col *= 1.0 + uPulse * 0.25;
  col = col / (1.0 + col * 0.55);
  col = pow(col, vec3(0.92));
  gl_FragColor = vec4(col * a, a);
}
`;

const SPHERE_FALLBACK: Record<ChiefState, SphereMode> = {
  off: "off", critical: "alarm", thinking: "thinking", delegating: "proposing", executing: "proposing", planning: "proposing",
  completed: "idle", warning: "waiting", monitoring: "idle", idle: "idle",
};

function compile(gl: WebGLRenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
  return s;
}

export function ChiefCore({ state, size, label, quality = 1, interactive = false, className = "" }: {
  state: ChiefState; size: number; label: string; quality?: number; interactive?: boolean; className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef(state);
  const [fallback, setFallback] = useState(false);
  stateRef.current = state;

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const gl = c.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: false, powerPreference: "low-power" });
    if (!gl) { setFallback(true); return; }
    let prog: WebGLProgram;
    try {
      prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error("link");
    } catch {
      setFallback(true);
      return;
    }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const u = (n: string) => gl.getUniformLocation(prog, n);
    const U = { res: u("uRes"), time: u("uTime"), amp: u("uAmp"), freq: u("uFreq"), blobs: u("uBlobs"), orbit: u("uOrbit"), glow: u("uGlow"), iri: u("uIri"), tint: u("uTint"), dark: u("uDark"), rot: u("uRot"), pulse: u("uPulse") };

    // Производительность: большое ядро — разрешение ×1 (материал гладкий, разницы не видно), малое — до ×1.5.
    const dpr = Math.min(size > 420 ? 1 : 1.5, window.devicePixelRatio || 1) * quality;
    c.width = Math.round(size * dpr);
    c.height = Math.round(size * dpr);
    gl.viewport(0, 0, c.width, c.height);

    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let params: CoreParams = { ...CORE_PARAMS[stateRef.current] };
    let shown = stateRef.current;
    let pulse = 0;
    let time = 3.7;
    let rot = { x: 0, y: 0 }, rotTarget = { x: 0, y: 0 };
    let last = performance.now();
    let raf = 0;
    let visible = true;

    let frame = 0;
    const draw = (now: number) => {
      // Спокойные состояния — 30 кадров/с: ноутбук рядом декодирует видео телефонов, GPU не тратим зря.
      const calm = CORE_PARAMS[stateRef.current].speed < 0.5 && pulse === 0;
      if (calm && !reduced && frame++ % 2 === 1) { if (visible && !document.hidden) raf = requestAnimationFrame(draw); return; }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const target = CORE_PARAMS[stateRef.current];
      if (shown !== stateRef.current) { shown = stateRef.current; pulse = 1; }
      params = reduced ? { ...target } : lerpParams(params, target, Math.min(1, dt * 2.2));
      pulse = reduced ? 0 : Math.max(0, pulse - dt * 1.4);
      time += dt * params.speed;
      rot.x += (rotTarget.x - rot.x) * Math.min(1, dt * 3);
      rot.y += (rotTarget.y - rot.y) * Math.min(1, dt * 3);
      gl.uniform2f(U.res, c.width, c.height);
      gl.uniform1f(U.time, time);
      gl.uniform1f(U.amp, params.amp);
      gl.uniform1f(U.freq, params.freq);
      gl.uniform1f(U.blobs, params.blobs);
      gl.uniform1f(U.orbit, params.orbit);
      gl.uniform1f(U.glow, params.glow);
      gl.uniform1f(U.iri, params.iri);
      gl.uniform3f(U.tint, params.tint[0], params.tint[1], params.tint[2]);
      gl.uniform1f(U.dark, params.dark);
      gl.uniform2f(U.rot, rot.x, rot.y);
      gl.uniform1f(U.pulse, pulse);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!reduced && visible && !document.hidden) raf = requestAnimationFrame(draw);
    };
    const start = () => { cancelAnimationFrame(raf); last = performance.now(); raf = requestAnimationFrame(draw); };

    const io = new IntersectionObserver(([e]) => { visible = !!e?.isIntersecting; if (visible) start(); });
    io.observe(c);
    const onVis = () => { if (!document.hidden) start(); };
    document.addEventListener("visibilitychange", onVis);
    // Интерактив: ядро поворачивается к курсору — медленно, с инерцией (не «прилипает» к мыши).
    const host = interactive ? c.closest<HTMLElement>("[data-core-host]") ?? c : null;
    const onMove = (e: PointerEvent) => {
      const r = (host ?? c).getBoundingClientRect();
      rotTarget = { x: ((e.clientX - r.left) / r.width - 0.5) * 0.7, y: ((e.clientY - r.top) / r.height - 0.5) * 0.45 };
      if (reduced) raf = requestAnimationFrame(draw);
    };
    const onLeave = () => { rotTarget = { x: 0, y: 0 }; };
    host?.addEventListener("pointermove", onMove);
    host?.addEventListener("pointerleave", onLeave);
    start();
    // Для reduced-motion: перерисовать кадр при смене состояния.
    const iv = reduced ? setInterval(() => { if (shown !== stateRef.current) requestAnimationFrame(draw); }, 500) : 0;

    return () => {
      cancelAnimationFrame(raf);
      if (iv) clearInterval(iv);
      io.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      host?.removeEventListener("pointermove", onMove);
      host?.removeEventListener("pointerleave", onLeave);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, [size, quality, interactive]);

  if (fallback) return <Sphere mode={SPHERE_FALLBACK[state]} size={size} label={label} />;
  return (
    <div className={`core ${className}`} data-state={state} role="img" aria-label={label} style={{ width: size, height: size }}>
      <canvas key={`${size}:${quality}`} ref={canvas} style={{ width: size, height: size }} aria-hidden="true" />
    </div>
  );
}
