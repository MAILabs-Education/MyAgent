import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import type { OrbitLayout, SignalArt } from "../../shared/desktop.js";
import "./signal-art.css";

const columns = 82;
const rows = 23;
const centered: [number, number] = [0, 0];
const frameInterval = 1000 / 30;
export type SignalPhase = "idle" | "thinking" | "tool" | "writing";
type GlyphStyle = OrbitLayout["signalGlyphs"];
const terminalGlyphs: Record<string, string> = { ":": ";", "+": ">", "*": "+", "#": "%", "@": "0", "X": "0", "%": "#" };

const phases = {
  idle: { rotation: 0, glyphs: ".:=+-*#@" },
  thinking: { rotation: 0, glyphs: ".:=+-*#@" },
  tool: { rotation: 0.19, glyphs: ".:|+-/#X" },
  writing: { rotation: -0.07, glyphs: ".,=+*#%@" },
} satisfies Record<SignalPhase, { rotation: number; glyphs: string }>;

function field(kind: OrbitLayout["ascii"], xTilt: number, yTilt: number, phase: SignalPhase, compact: boolean, style: GlyphStyle) {
  const width = compact ? 38 : columns;
  const height = compact ? 7 : rows;
  const scale = 17 + yTilt * 2;
  const { rotation, glyphs } = phases[phase];
  const angle = 0.21 + xTilt * 0.37 + rotation;
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const lines: string[] = [];
  for (let row = 0; row < height; row++) {
    let line = "";
    for (let column = 0; column < width; column++) {
      const x = (column / width - 0.5) * columns / 2.45;
      const y = (row / height - 0.5) * rows + 0.4;
      const u = x * cosine - y * sine;
      const v = x * sine + y * cosine;
      const distance = Math.hypot(u / scale, v / 4.0);
      const bevel = Math.hypot((u + 1.8) / 10.1, (v - 0.75) / 7.6);
      const pole = Math.hypot((x + 2.1) / 4.8, (y + 0.4) / 4.0);
      const texture = Math.abs(Math.round(row * 71 + column * 23));
      let glyph = " ";
      if (kind === "terrain") {
        const height = 0.9 * Math.exp(-((u + 2) ** 2 / 37 + (v - 1) ** 2 / 9))
          + 0.65 * Math.exp(-((u - 4) ** 2 / 35 + (v + 1.8) ** 2 / 12));
        const contour = height * 11;
        if (height > 0.04 && Math.abs(contour - Math.round(contour)) < 0.3) {
          glyph = ".:+*=#"[Math.min(5, Math.floor(height * 4))];
        }
      } else {
        if (Math.abs(distance - 1) < 0.11) glyph = x > 0 ? "+" : "-";
        if (Math.abs(distance - 0.82) < 0.065 && texture % 3) glyph = ".";
        if (kind === "signal" && Math.abs(bevel - 1) < 0.082 && (v + u > -6 || texture % 5)) {
          glyph = v > 0 ? ":" : "=";
        }
        if (pole < 0.94) glyph = phase === "idle" ? " .:+=*#"[(texture % 5) + 2] : "#";
        if (pole < 0.39) glyph = phase === "idle" ? "+" : "@";
      }
      if (glyph === " " && kind !== "minimal" && texture % 131 === 0) glyph = ".";
      if (glyph === " " && x === 0 && Math.abs(y) < 2) glyph = "|";
      const character = glyphs[phases.idle.glyphs.indexOf(glyph)] ?? glyph;
      line += style === "terminal" ? terminalGlyphs[character] ?? character
        : style === "sparse" && texture % 4 === 0 ? " " : character;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

export function Signal({ kind, phase = "idle", compact = false, motion = "responsive", glyphStyle = "classic", art }: {
  kind: OrbitLayout["ascii"]; phase?: SignalPhase; compact?: boolean; motion?: OrbitLayout["signalMotion"]; glyphStyle?: GlyphStyle;
  art?: SignalArt;
}) {
  const [pose, setPose] = useState(centered);
  const target = useRef(centered);
  const current = useRef(centered);
  const frameRequest = useRef<number | null>(null);
  const lastFrame = useRef(0);
  const focused = useRef(false);
  const reducedMotion = useRef(false);
  const drawing = useMemo(() => art && {
    text: art.lines.join("\n"),
    size: {
      "--signal-art-columns": Math.max(1, ...art.lines.map(line => line.length)),
      "--signal-art-rows": Math.max(1, art.lines.length),
    } as CSSProperties,
  }, [art]);
  const frame = useMemo(() => drawing?.text ?? field(kind, ...pose, phase, compact, glyphStyle),
    [drawing, kind, pose, phase, compact, glyphStyle]);
  const [xTilt, yTilt] = pose;
  const tilt = drawing && (xTilt !== 0 || yTilt !== 0)
    ? `perspective(480px) rotateX(${yTilt * 10}deg) rotateY(${-xTilt * 12}deg)` : undefined;

  function canAnimate() {
    return motion !== "still" && !reducedMotion.current && focused.current && document.visibilityState === "visible";
  }

  function draw(now: number) {
    frameRequest.current = null;
    if (!canAnimate()) return;
    // A display's frame timestamp may fall just short of two 60 Hz refreshes.
    if (now - lastFrame.current < frameInterval - 1) {
      frameRequest.current = requestAnimationFrame(draw);
      return;
    }
    lastFrame.current = now;
    const [x, y] = current.current;
    const [toX, toY] = target.current;
    const settled = Math.hypot(toX - x, toY - y) < 0.045;
    current.current = settled ? target.current : [x + (toX - x) * 0.48, y + (toY - y) * 0.48];
    setPose(current.current);
    if (!settled) frameRequest.current = requestAnimationFrame(draw);
  }

  function moveTo(next: [number, number]) {
    if (!canAnimate() || next[0] === target.current[0] && next[1] === target.current[1]) return;
    target.current = next;
    if (frameRequest.current === null) frameRequest.current = requestAnimationFrame(draw);
  }

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const stop = () => {
      if (frameRequest.current !== null) cancelAnimationFrame(frameRequest.current);
      frameRequest.current = null;
    };
    const reset = () => {
      stop();
      lastFrame.current = 0;
      current.current = centered;
      target.current = centered;
      setPose(centered);
    };
    const preferenceChanged = () => {
      reducedMotion.current = media.matches;
      if (reducedMotion.current) reset();
    };
    const syncActivity = () => {
      focused.current = document.hasFocus();
      if (!focused.current || document.visibilityState !== "visible") reset();
    };
    const blur = () => {
      focused.current = false;
      reset();
    };
    reducedMotion.current = media.matches;
    focused.current = document.hasFocus();
    reset();
    media.addEventListener("change", preferenceChanged);
    window.addEventListener("focus", syncActivity);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", syncActivity);
    return () => {
      stop();
      media.removeEventListener("change", preferenceChanged);
      window.removeEventListener("focus", syncActivity);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", syncActivity);
    };
  }, [motion]);
  return (
    <div data-testid="harness-signal" data-phase={phase} data-motion={motion} data-glyphs={glyphStyle} data-art={art?.title}
      className={compact ? "signal signal-compact" : "signal"} style={drawing?.size} aria-hidden="true"
      onPointerMove={event => {
        if (event.pointerType !== "mouse" || !canAnimate()) return;
        const box = event.currentTarget.getBoundingClientRect();
        const x = Math.round(((event.clientX - box.left) / box.width - 0.5) * 12) / 6;
        const y = Math.round(((event.clientY - box.top) / box.height - 0.5) * 12) / 6;
        const amplitude = motion === "subtle" ? 0.42 : 1;
        moveTo([x * amplitude, y * amplitude]);
      }} onPointerLeave={() => moveTo(centered)}>
      <span className="signal-corner corner-tl">+</span><span className="signal-corner corner-tr">+</span>
      <span className="signal-corner corner-bl">+</span><span className="signal-corner corner-br">+</span>
      <pre className={phase === "idle" ? "signal-field" : "signal-field signal-working"} style={tilt ? { transform: tilt } : undefined}>{frame}</pre>
    </div>
  );
}
