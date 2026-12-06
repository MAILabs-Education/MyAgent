import { randomUUID } from "node:crypto";
import { session, webContents, WebContentsView, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type Rectangle, type Session } from "electron";
import type { canvasAppearance } from "../../shared/canvas-appearance.js";
import type { CanvasTab } from "../../shared/canvas.js";

type GuestState = { value: unknown; version: number };
type Options = {
  preloadPath: string;
  readState(ownerId: string, tabId: string, stateVersion: number): Promise<GuestState>;
  writeState(ownerId: string, tabId: string, stateVersion: number, expectedVersion: number, value: unknown): Promise<{ version: number }>;
  isCurrent?(owner: BrowserWindow, input: CanvasGuestMount): boolean | Promise<boolean>;
  onFailure?(owner: BrowserWindow, message: string): void;
};

export type CanvasGuestMount = {
  tab: CanvasTab;
  draftId?: string;
  revision: number;
  ownerId: string;
  environment: { theme: string; locale: string; appearance: ReturnType<typeof canvasAppearance> };
  bounds: Rectangle;
};

const scheme = "orbit-widget";
const channel = "orbit-widget:";
const maxStateBytes = 64 * 1024;
const guestError = "Не удалось запустить изолированный холст.";
const cancelled = "Холст уже закрыт.";

function appearanceStyles({ colorScheme, tokens }: CanvasGuestMount["environment"]["appearance"]) {
  const variables = Object.entries(tokens).map(([name, value]) => `--orbit-${name}: ${value};`).join("\n");
  return `@layer orbit-defaults {
    :where(:root) {
      ${variables}
      color-scheme: ${colorScheme};
    }
    :where(body) {
      color: var(--orbit-ink);
      background: var(--orbit-bg);
      font: 14px/1.5 var(--orbit-font);
    }
    :where(a) { color: var(--orbit-accent); }
    :where(code, kbd, pre) { font-family: var(--orbit-mono); }
    :where(button, input:is([type=button], [type=reset], [type=submit]), select, textarea,
      input:not([type=checkbox], [type=radio], [type=range], [type=color], [type=file])) {
      color: var(--orbit-ink);
      font: inherit;
      min-height: var(--orbit-control-height);
      border: 1px solid var(--orbit-control-border);
      border-radius: var(--orbit-radius);
      padding: 6px 10px;
      background: var(--orbit-well);
    }
    :where(button, input:is([type=button], [type=reset], [type=submit])) { background: transparent; }
    :where(button, input:is([type=button], [type=reset], [type=submit])):where(:hover:not(:disabled)) {
      background: var(--orbit-raised);
    }
    :where(a, button, input, select, textarea):where(:focus-visible) {
      outline: 2px solid var(--orbit-accent);
      outline-offset: 2px;
    }
  }`;
}

async function beforeTimeout<T>(operation: Promise<T>): Promise<T> {
  let deadline: ReturnType<typeof setTimeout>;
  try {
    const timeout = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error(guestError)), 5000);
    });
    return await Promise.race([operation, timeout]);
  } finally { clearTimeout(deadline!); }
}

function stateUpdate(input: unknown): { value: unknown; expectedVersion: number } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Укажите состояние и его версию.");
  const { json, expectedVersion } = input as { json?: unknown; expectedVersion?: unknown };
  if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new Error("Недопустимая версия состояния холста.");
  }
  if (typeof json !== "string" || Buffer.byteLength(json) > maxStateBytes) {
    throw new Error("Состояние холста должно занимать до 64 КиБ.");
  }
  return { value: JSON.parse(json) as unknown, expectedVersion };
}

function boundsFor(owner: BrowserWindow, requested: Rectangle): Rectangle {
  const { x, y, width, height } = requested;
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0) {
    throw new Error("Недопустимая область холста.");
  }
  const area = owner.getContentBounds();
  const scale = owner.webContents.getZoomFactor();
  const clamp = (value: number, maximum: number) => Math.min(maximum, Math.max(0, Math.round(value * scale)));
  const left = clamp(x, area.width);
  const top = clamp(y, area.height);
  return { x: left, y: top, width: clamp(x + width, area.width) - left, height: clamp(y + height, area.height) - top };
}

function separateRenderer(owner: BrowserWindow, view: WebContentsView): boolean {
  const guest = view.webContents;
  if (owner.isDestroyed() || guest.isDestroyed()) return false;
  const pid = guest.getOSProcessId();
  return pid > 0 && !webContents.getAllWebContents().some(other => other !== guest && !other.isDestroyed() && other.getOSProcessId() === pid);
}

function response(origin: string, body: string, type: string) {
  return new Response(body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-DNS-Prefetch-Control": "off",
      "Content-Security-Policy": [
        "sandbox allow-scripts allow-forms", "default-src 'none'", `script-src ${origin}/widget.js`,
        `style-src ${origin}/appearance.css ${origin}/widget.css 'unsafe-inline'`, "img-src data: blob:", "connect-src 'none'",
        "object-src 'none'", "frame-src 'none'", "worker-src 'none'", "base-uri 'none'",
        "form-action 'none'", "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

export function createCanvasGuests(options: Options) {
  type Mount = {
    input: CanvasGuestMount;
    view: WebContentsView;
    origin: string;
    boot: string;
    url: string;
    guarded: boolean;
    launched: boolean;
    heartbeat: number;
    bounds: Rectangle;
    scriptServed: boolean;
    scriptReady: boolean;
    scriptFailed: boolean;
    failed: boolean;
    preview?: GuestState;
    writes: number[];
    watchdog?: ReturnType<typeof setInterval>;
    onClosed(): void;
  };
  const active = new Map<BrowserWindow, Mount>();
  const requests = new Map<BrowserWindow, { bounds: Rectangle }>();
  const instances = new Map<string, { owner: BrowserWindow; mount: Mount }>();
  const partitions = new Map<boolean, Promise<Session>>();

  function partition(preview: boolean): Promise<Session> {
    const pending = partitions.get(preview);
    if (pending) return pending;
    const setup = async () => {
      const current = session.fromPartition(preview ? "orbit-widget-preview" : "orbit-widget-runtime", { cache: false });
      current.setPermissionCheckHandler(() => false);
      current.setPermissionRequestHandler((_contents, _permission, finish) => finish(false));
      current.setDevicePermissionHandler(() => false);
      current.setDisplayMediaRequestHandler((_request, finish) => finish({}));
      current.on("will-download", event => event.preventDefault());
      await current.setProxy({ mode: "fixed_servers", proxyRules: "127.0.0.1:9", proxyBypassRules: "<-loopback>" });
      const allowedResources = new Set(["/boot", "/", "/widget.js", "/widget.css", "/appearance.css"]);
      current.webRequest.onBeforeRequest((request, finish) => {
        let accepted = false;
        try {
          const url = new URL(request.url);
          const binding = instances.get(url.host);
          accepted = url.protocol === scheme + ":" && request.method === "GET" && !url.search &&
            Boolean(binding && binding.mount.view.webContents.id === request.webContentsId && allowedResources.has(url.pathname));
        } catch { /* The guest session denies unknown requests. */ }
        finish({ cancel: !accepted });
      });
      current.protocol.handle(scheme, request => {
        const url = new URL(request.url);
        const binding = instances.get(url.host);
        if (!binding || url.search || request.method !== "GET") return new Response(null, { status: 404 });
        const { owner, mount } = binding;
        const { tab } = mount.input;
        if (url.pathname === "/boot") {
          return response(mount.origin, "<!doctype html><meta charset=utf-8>", "text/html; charset=utf-8");
        }
        if (!mount.launched || !separateRenderer(owner, mount.view)) return new Response(null, { status: 403 });
        if (url.pathname === "/") {
          const html = '<!doctype html><meta charset=utf-8><meta name="viewport" content="width=device-width, initial-scale=1">' +
            '<link rel="stylesheet" href="/appearance.css"><link rel="stylesheet" href="/widget.css">' +
            '<script defer src="/widget.js"></script><body>' + tab.html;
          return response(mount.origin, html, "text/html; charset=utf-8");
        }
        if (url.pathname === "/appearance.css") {
          return response(mount.origin, appearanceStyles(mount.input.environment.appearance), "text/css; charset=utf-8");
        }
        if (url.pathname === "/widget.css") return response(mount.origin, tab.css, "text/css; charset=utf-8");
        if (url.pathname === "/widget.js" && mount.guarded) {
          mount.scriptServed = true;
          return response(mount.origin, tab.js, "text/javascript; charset=utf-8");
        }
        return new Response(null, { status: 403 });
      });
      return current;
    };
    const promise = setup();
    partitions.set(preview, promise);
    return promise;
  }

  function close(owner: BrowserWindow) {
    requests.delete(owner);
    const mount = active.get(owner);
    if (!mount) return;
    active.delete(owner);
    instances.delete(new URL(mount.origin).host);
    owner.removeListener("closed", mount.onClosed);
    if (mount.watchdog) clearInterval(mount.watchdog);
    const contents = mount.view.webContents;
    if (!owner.isDestroyed()) {
      if (!contents.isDestroyed() && contents.isFocused()) owner.webContents.focus();
      owner.contentView.removeChildView(mount.view);
    }
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  }

  function resize(owner: BrowserWindow, bounds: Rectangle) {
    const request = requests.get(owner);
    if (request) request.bounds = bounds;
    const mount = active.get(owner);
    if (!mount || owner.isDestroyed()) return;
    mount.bounds = bounds;
    const visible = boundsFor(owner, bounds);
    mount.view.setBounds(visible);
    mount.view.setVisible(mount.scriptReady && !mount.scriptFailed && visible.width > 0 && visible.height > 0);
  }

  function scopedIPC(owner: BrowserWindow, mount: Mount) {
    const contents = mount.view.webContents;
    const from = (event: IpcMainInvokeEvent | IpcMainEvent, url: string) =>
      active.get(owner) === mount && event.sender === contents && event.senderFrame === contents.mainFrame &&
      event.senderFrame?.url === url;
    const current = async (event: IpcMainInvokeEvent) => {
      if (!mount.guarded || !from(event, mount.url) || (options.isCurrent && !await options.isCurrent(owner, mount.input)) ||
          !from(event, mount.url)) throw new Error(cancelled);
    };
    contents.ipc.on(channel + "guarded", event => {
      const allowed = from(event, mount.launched ? mount.url : mount.boot) && separateRenderer(owner, mount.view);
      if (allowed && mount.launched) mount.guarded = true;
      event.returnValue = allowed;
    });
    contents.ipc.on(channel + "heartbeat", event => {
      if (from(event, mount.url)) mount.heartbeat = Date.now();
    });
    contents.ipc.on(channel + "script-error", event => {
      if (!from(event, mount.url)) return;
      mount.scriptFailed = true;
      if (mount.scriptReady) {
        close(owner);
        options.onFailure?.(owner, "В коде вкладки возникла ошибка.");
      }
    });
    contents.ipc.handle(channel + "environment", async event => {
      await current(event);
      return { ...mount.input.environment, preview: Boolean(mount.preview) };
    });
    contents.ipc.handle(channel + "read", async event => {
      await current(event);
      const { ownerId, tab } = mount.input;
      const result = mount.preview ?? await options.readState(ownerId, tab.id, tab.stateVersion);
      await current(event);
      return result;
    });
    contents.ipc.handle(channel + "write", async (event, update: unknown) => {
      await current(event);
      const now = Date.now();
      mount.writes = mount.writes.filter(past => past > now - 1000);
      if (mount.writes.length >= 10) throw new Error("Слишком частые записи состояния холста.");
      mount.writes.push(now);
      const { value, expectedVersion } = stateUpdate(update);
      if (mount.preview) {
        if (mount.preview.version !== expectedVersion) throw new Error("Состояние холста изменилось. Прочитайте его снова.");
        mount.preview = { value, version: expectedVersion + 1 };
        return { version: mount.preview.version };
      }
      const { ownerId, tab } = mount.input;
      const result = await options.writeState(ownerId, tab.id, tab.stateVersion, expectedVersion, value);
      await current(event);
      return result;
    });
  }

  const guests = {
    async mount(owner: BrowserWindow, input: CanvasGuestMount) {
      close(owner);
      const request = { bounds: input.bounds };
      requests.set(owner, request);
      let guestSession: Session;
      try {
        guestSession = await partition(Boolean(input.draftId));
        if (requests.get(owner) !== request) return;
      } finally {
        if (requests.get(owner) === request) requests.delete(owner);
      }
      if (owner.isDestroyed()) throw new Error(cancelled);
      const origin = `${scheme}://${randomUUID()}`;
      const view = new WebContentsView({ webPreferences: {
        session: guestSession, preload: options.preloadPath, sandbox: true, contextIsolation: true,
        nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
        webSecurity: true, webviewTag: false, disableDialogs: true, navigateOnDragDrop: false,
        spellcheck: false, devTools: false,
      } });
      const mount: Mount = {
        input, origin, view, boot: origin + "/boot", url: origin + "/", guarded: false, launched: false,
        heartbeat: Date.now(), bounds: request.bounds, scriptServed: false, scriptReady: false, scriptFailed: false,
        failed: false, writes: [], onClosed: () => close(owner),
      };
      if (input.draftId) mount.preview = { value: null, version: 0 };
      active.set(owner, mount);
      instances.set(new URL(origin).host, { owner, mount });
      owner.once("closed", mount.onClosed);
      const contents = view.webContents;
      const fail = () => {
        if (active.get(owner) !== mount) return;
        mount.failed = true;
        close(owner);
        if (!owner.isDestroyed()) options.onFailure?.(owner, guestError);
      };
      const deny = (event: { preventDefault(): void }) => event.preventDefault();
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.setAudioMuted(true);
      contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
      contents.on("will-attach-webview", deny);
      contents.on("will-frame-navigate", deny);
      contents.on("will-redirect", deny);
      contents.on("render-process-gone", fail);
      contents.on("before-input-event", (event, key) => {
        if (key.type !== "keyDown") return;
        if ((key.meta || key.control) && key.key === "Escape") {
          event.preventDefault();
          if (!owner.isDestroyed()) owner.webContents.focus();
        }
        if ((key.meta || key.control) && ["c", "v", "x"].includes(key.key.toLowerCase())) event.preventDefault();
      });
      scopedIPC(owner, mount);
      view.setVisible(false);
      owner.contentView.addChildView(view);
      resize(owner, mount.bounds);
      try {
        // Start with a trusted empty page and require a dedicated renderer before serving authored code.
        await beforeTimeout(contents.loadURL(mount.boot));
        if (mount.failed) throw new Error(guestError);
        if (active.get(owner) !== mount) return;
        if (!separateRenderer(owner, view) || (options.isCurrent && !await options.isCurrent(owner, input))) throw new Error(guestError);
        if (active.get(owner) !== mount) return;
        // The native file chooser interceptor requires a running renderer target.
        contents.debugger.attach("1.3");
        await beforeTimeout(contents.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }));
        if (active.get(owner) !== mount) return;
        contents.debugger.once("detach", fail);
        mount.launched = true;
        await beforeTimeout(contents.loadURL(mount.url));
        if (mount.failed) throw new Error(guestError);
        if (active.get(owner) !== mount) return;
        if (!mount.guarded || !mount.scriptServed || mount.scriptFailed || !separateRenderer(owner, view)) throw new Error(guestError);
        mount.scriptReady = true;
        mount.heartbeat = Date.now();
        mount.watchdog = setInterval(() => {
          if (owner.isDestroyed() || !owner.isVisible() || owner.isMinimized() || !owner.isFocused() || !view.getVisible()) {
            mount.heartbeat = Date.now();
            return;
          }
          if (Date.now() - mount.heartbeat <= 2500) return;
          if (separateRenderer(owner, view)) contents.forcefullyCrashRenderer();
          fail();
        }, 500);
        mount.watchdog.unref();
        resize(owner, mount.bounds);
      } catch {
        if (active.get(owner) !== mount) {
          if (mount.failed) throw new Error(guestError);
          return;
        }
        if (separateRenderer(owner, view) && !contents.isCrashed()) contents.forcefullyCrashRenderer();
        close(owner);
        throw new Error(guestError);
      }
    },
    refreshTab(owner: BrowserWindow, ownerId: string, tabId: string): void {
      const mount = active.get(owner);
      if (!mount || mount.input.draftId || mount.input.ownerId !== ownerId || mount.input.tab.id !== tabId) return;
      void guests.mount(owner, { ...mount.input, bounds: mount.bounds }).catch(() => {
        if (!owner.isDestroyed()) options.onFailure?.(owner, guestError);
      });
    },
    resize,
    focus(owner: BrowserWindow) {
      const mount = active.get(owner);
      if (!mount?.scriptReady || !mount.view.getVisible() || mount.view.webContents.isDestroyed()) return false;
      mount.view.webContents.focus();
      return true;
    },
    close,
    closeAll() {
      requests.clear();
      for (const owner of active.keys()) close(owner);
    },
  };
  return guests;
}
