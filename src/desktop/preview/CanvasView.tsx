import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { CanvasBackground, CanvasTab, CanvasTheme } from "../../shared/canvas.js";
import { canvasAppearance } from "../../shared/canvas-appearance.js";
import type { DesktopBridge } from "../../shared/desktop.js";
import type { ConsoleState } from "./useConsole.js";
import "./canvas.css";

export function canvasAppearanceStyle(theme: CanvasTheme): CSSProperties {
  const { colorScheme, tokens } = canvasAppearance(theme);
  return { colorScheme, ...Object.fromEntries(Object.entries(tokens).map(([name, value]) => ["--" + name, value])) };
}

export function AnimatedBackground({ bridge, background, draftId, active, paused, onError }: {
  bridge: DesktopBridge; background: CanvasBackground; draftId?: string;
  active: boolean; paused: boolean; onError(reason: unknown): void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<{ id: string; url: string }>();
  const asset = background?.assetId;
  const program = background?.program;
  useEffect(() => {
    if (!asset || !bridge.canvasImage) return;
    let current = true;
    void bridge.canvasImage(asset, draftId).then(url => {
      if (current) setImage({ id: asset, url });
    }).catch(reason => { if (current) onError(reason); });
    return () => { current = false; };
  }, [bridge, asset, draftId, onError]);

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context || !program || !active || !bridge.canvasBackgroundStart || !bridge.canvasBackgroundFrame) return;

    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    let stopped = false;
    let drawing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let runtime: string | null = null;
    let total = 0;
    let lastTick: number | undefined;
    let painted = false;
    const clearTimer = () => { clearTimeout(timer); timer = undefined; };
    const stopRuntime = (id: string) => void bridge.canvasBackgroundStop?.(id).catch(() => undefined);

    function schedule() {
      if (stopped || drawing || timer || document.hidden || !document.hasFocus()) return;
      if ((paused || motion.matches) && painted) return;
      timer = setTimeout(() => { timer = undefined; void frame(); }, 83);
    }
    function visibility() {
      if (document.hidden || !document.hasFocus()) { clearTimer(); lastTick = undefined; }
      else schedule();
    }
    function resize() {
      painted = false;
      schedule();
    }
    function motionChanged() {
      lastTick = undefined;
      painted = false;
      schedule();
    }
    async function frame() {
      if (stopped || document.hidden || !document.hasFocus() || !element || !context) return;
      drawing = true;
      try {
        runtime ??= await bridge.canvasBackgroundStart!(draftId);
        if (!runtime) return;
        if (stopped) { stopRuntime(runtime); return; }
        if (document.hidden || !document.hasFocus()) return;
        const width = Math.min(8192, Math.round(element.clientWidth));
        const height = Math.min(8192, Math.round(element.clientHeight));
        if (!width || !height) return;
        const now = performance.now();
        if (lastTick !== undefined) total += Math.min(now - lastTick, 250);
        lastTick = now;
        const glyphs = await bridge.canvasBackgroundFrame!(runtime, {
          elapsedMs: paused || motion.matches ? 0 : total % 86_400_000, viewport: { width, height },
        });
        if (stopped || !glyphs || document.hidden || !document.hasFocus()) return;
        const dpr = Math.min(devicePixelRatio, 2);
        if (element.width !== Math.round(width * dpr)) element.width = Math.round(width * dpr);
        if (element.height !== Math.round(height * dpr)) element.height = Math.round(height * dpr);
        context.setTransform(dpr, 0, 0, dpr, 0, 0);
        context.clearRect(0, 0, width, height);
        context.textAlign = "center";
        context.textBaseline = "middle";
        const palette = getComputedStyle(element);
        for (const { x, y, glyph, size, color } of glyphs) {
          context.fillStyle = palette.getPropertyValue("--" + color);
          context.font = size + 'px "SF Mono", Menlo, monospace';
          context.fillText(glyph, x * width, y * height);
        }
        painted = true;
        element.dataset.frame = String(Number(element.dataset.frame ?? 0) + 1);
      } catch (reason) {
        if (!stopped) { stopped = true; if (runtime) stopRuntime(runtime); onError(reason); }
      } finally { drawing = false; schedule(); }
    }

    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener("focus", visibility);
    window.addEventListener("blur", visibility);
    document.addEventListener("visibilitychange", visibility);
    motion.addEventListener("change", motionChanged);
    schedule();
    return () => {
      stopped = true;
      clearTimer();
      observer.disconnect();
      window.removeEventListener("focus", visibility);
      window.removeEventListener("blur", visibility);
      document.removeEventListener("visibilitychange", visibility);
      motion.removeEventListener("change", motionChanged);
      if (runtime) stopRuntime(runtime);
      context.clearRect(0, 0, element.width, element.height);
    };
  }, [bridge, program, active, paused, draftId, onError]);

  if (!background) return null;
  return <div className="canvas-background" aria-hidden="true" style={{
    backgroundColor: background.color,
    backgroundImage: asset && image?.id === asset ? 'url("' + image.url + '")' : undefined,
  }}>
    {program && <canvas ref={canvas} data-testid="canvas-background" data-frame="0" />}
  </div>;
}

export function CanvasSurface({ bridge, tab, draftId, rev, visible, nativeBody, onReady, variant }: {
  bridge: DesktopBridge; tab: CanvasTab; draftId?: string; rev: number; visible: boolean;
  nativeBody: ReactNode; onReady?(id: string, ready: boolean): void; variant: "inline" | "screen";
}) {
  const host = useRef<HTMLDivElement>(null);
  const [mount, setMount] = useState<{ key: string; error?: string }>();
  const { id, title, legacyPanel, nativeComponent } = tab;
  const guest = !legacyPanel && !nativeComponent;
  const key = [id, draftId, rev].join("/");
  const reportReady = useEffectEvent((id: string, ready: boolean) => onReady?.(id, ready));
  useLayoutEffect(() => {
    if (!guest || !visible || !host.current || !bridge.canvasMount) return;
    const node = host.current;
    const viewport = variant === "inline" ? node.closest("[data-canvas-viewport]") : null;
    let current = true;
    let starting = false;
    let failedMount = false;
    let animation = 0;
    let last = "";
    function bounds() {
      const area = node.getBoundingClientRect();
      const clip = viewport?.getBoundingClientRect();
      const x = Math.ceil(Math.max(0, area.left, clip?.left ?? 0));
      const y = Math.ceil(Math.max(0, area.top, clip?.top ?? 0));
      const width = Math.max(0, Math.floor(Math.min(innerWidth, area.right, clip?.right ?? innerWidth)) - x);
      const height = Math.max(0, Math.floor(Math.min(innerHeight, area.bottom, clip?.bottom ?? innerHeight)) - y);
      return width && height ? { x, y, width, height } : { x: 0, y: 0, width: 0, height: 0 };
    }
    function failed(reason: unknown) {
      if (!current) return;
      failedMount = true;
      setMount({ key, error: reason instanceof Error ? reason.message : String(reason) });
      reportReady(id, false);
    }
    function measure() {
      cancelAnimationFrame(animation);
      animation = requestAnimationFrame(() => {
        if (!current || failedMount) return;
        const area = bounds();
        if (!starting) {
          if (!area.width || !area.height) return;
          starting = true;
            last = JSON.stringify(area);
          setMount(undefined);
          void bridge.canvasMount!(id, draftId, area).then(() => {
            if (!current || failedMount) return;
            setMount({ key });
            reportReady(id, true);
            last = "";
            measure();
          }).catch(failed);
        } else if (last !== JSON.stringify(area)) {
          last = JSON.stringify(area);
          void bridge.canvasResize?.(area).catch(failed);
        }
      });
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(document.documentElement);
    if (viewport) observer.observe(viewport);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { capture: true, passive: true });
    const off = bridge.onCanvasGuestFailed?.(failed);
    measure();
    return () => {
      current = false;
      off?.();
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      cancelAnimationFrame(animation);
      if (starting) void bridge.canvasUnmount?.().catch(() => undefined);
    };
  }, [bridge, draftId, guest, id, key, variant, visible]);
  return <div className="canvas-surface" data-variant={variant}>
    {guest ? <>
      {variant === "inline" && <div className="canvas-surface-bar">
        <button className="text-button" title="Обратно в Orbit · ⌘ Esc" type="button"
          disabled={mount?.key !== key || Boolean(mount.error) || !visible}
          onClick={() => void bridge.canvasFocus?.().catch(() => undefined)}>
          <span className="mono" aria-hidden="true">[↳]</span> Перейти в холст
        </button>
      </div>}
      <div ref={host} className="canvas-guest" data-testid="canvas-guest-host" aria-label={title}>
        {mount?.key === key ? (mount.error && <p className="empty-row" role="alert">{mount.error}</p>) :
          <p className="empty-row" role="status">Открываю холст…</p>}
      </div>
    </> : <div className="canvas-native">{nativeBody}</div>}
  </div>;
}

export function AppearanceEditor({ state, model, initialPrompt, send, close }: {
  state: ConsoleState; model: string; initialPrompt?: string; send(prompt: string): void; close(): void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  return <section className="settings-section canvas-editor">
    <form className="settings-form" onSubmit={event => {
      event.preventDefault();
      if (prompt.trim() && model && !state.running && !state.activity) send(prompt.trim());
    }}>
      <label>Как изменить оформление<textarea rows={4} value={prompt} onChange={event => setPrompt(event.target.value)} /></label>
      <p className="muted">Опишите тему, фон или содержимое вкладки. Черновик появится в чате.</p>
      <button className="button primary" disabled={!model || !prompt.trim() || Boolean(state.activity) || state.running}>
        Подготовить черновик
      </button>
    </form>
    <div className="canvas-editor-actions">
      <button className="button" type="button" disabled={!state.canvas || Boolean(state.activity)} onClick={() => void state.importCanvasBackground(close)}>Загрузить PNG</button>
      <button className="button" type="button" disabled={!state.canvas?.canUndo || Boolean(state.activity)} onClick={() => void state.changeCanvas("undo")}>Отменить</button>
      <button className="button" type="button" disabled={!state.canvas?.canRedo || Boolean(state.activity)} onClick={() => void state.changeCanvas("redo")}>Повторить</button>
      <button className="button" type="button" disabled={!state.canvas?.rev || Boolean(state.activity)} onClick={() => void state.changeCanvas("reset")}>Сбросить</button>
    </div>
  </section>;
}
