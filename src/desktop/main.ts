import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, net, Notification, protocol, safeStorage, session, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import { z } from "zod";
import type { PortfolioRefreshEvent } from "../shared/canvas.js";
import type { DroppedDocumentsResult } from "../shared/desktop.js";
import { createDesktopAuth } from "./auth/index.js";
import { createCanvasBridge } from "./canvas/bridge.js";
import { createMcpCredentialCodec } from "./auth/mcp-credentials.js";
import { createMcpOAuthVault, isMcpOAuthMarker } from "./auth/mcp-oauth-vault.js";
import { authorizeMcpOAuth, refreshMcpOAuth } from "./auth/mcp-oauth.js";
import { createLayoutHandlers } from "./layout/index.js";
import { createWorkerClient } from "./worker/client.js";

const directory = fileURLToPath(new URL(".", import.meta.url));
const rendererDir = resolve(directory, "../renderer");
const rendererUrl = "orbit://app/desktop.html";
const contentSecurityPolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "connect-src 'none'", "object-src 'none'", "base-uri 'none'",
  "form-action 'none'", "frame-ancestors 'none'",
].join("; ");

protocol.registerSchemesAsPrivileged([
  { scheme: "orbit", privileges: { standard: true, secure: true } },
  { scheme: "orbit-widget", privileges: { standard: true, secure: true } },
]);
app.setName("Orbit");

type Auth = Awaited<ReturnType<typeof createDesktopAuth>>;
const credentialCodec = createMcpCredentialCodec(safeStorage);
let auth: Auth | undefined;
let window: BrowserWindow | null = null;
let worker: ReturnType<typeof createWorkerClient> | undefined;
let quitting = false;
let signingOut = false;
let authEpoch = 0;
let cancelMcpAuthorizations: (() => void) | undefined;
let cancelLayoutProposals: (() => void) | undefined;
const suspendedOwners = new Set<string>();

async function verifiedOwner(account: Auth) {
  if (signingOut || quitting) return null;
  const epoch = authEpoch;
  const identity = await account.identity();
  if (signingOut || quitting || authEpoch !== epoch || !identity || suspendedOwners.has(identity)) return null;
  return identity;
}

async function serveRenderer(request: Request) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.host !== "app" || url.username || url.password) {
    return new Response(null, { status: 404 });
  }
  if (url.pathname !== "/desktop.html" && !/^\/assets\/[\w.-]+$/.test(url.pathname)) {
    return new Response(null, { status: 404 });
  }
  try {
    const local = await net.fetch(pathToFileURL(join(rendererDir, url.pathname)).href);
    const headers = new Headers(local.headers);
    headers.set("Content-Security-Policy", contentSecurityPolicy);
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(local.body, { status: local.status, headers });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function trustedSender(event: IpcMainInvokeEvent): BrowserWindow | null {
  if (!window || window.isDestroyed() || event.sender !== window.webContents) return null;
  const frame = event.senderFrame;
  return frame?.parent === null && frame.url === rendererUrl ? window : null;
}

function parseAuthOptions(input: unknown): { enablePlan?: boolean; newAccount?: boolean } | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Некорректные параметры входа.");
  const values = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    if (!["enablePlan", "newAccount"].includes(key) || typeof value !== "boolean") {
      throw new Error("Некорректные параметры входа.");
    }
  }
  return { enablePlan: values.enablePlan === true, newAccount: values.newAccount === true };
}

const idSchema = z.uuid();
const droppedPaths = z.array(z.string().max(4096).refine(value => isAbsolute(value) && !value.includes("\0"))).min(1).max(5);
const modelSchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i);
const extensionName = z.string().trim().min(1).max(128);
const oauthClientId = z.string().trim().min(1).max(2048).refine((value) => !/[\x00-\x1f\x7f]/u.test(value));
const scriptPath = z.string().min(1).max(240);
const scriptDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const runRequest = z.strictObject({
  requestId: idSchema, prompt: z.string().trim().min(1).max(20_000),
  model: modelSchema, web: z.boolean(), skills: z.array(extensionName).max(20).optional(), canvasTabId: idSchema.optional(),
});
const portfolioRefreshConfig = z.strictObject({
  tabId: idSchema, serverId: extensionName, toolName: extensionName,
  intervalSeconds: z.number().int().min(5).max(86_400), limitPct: z.number().gt(0).max(100), enabled: z.boolean(),
});
const serverConfig = z.strictObject({
  id: z.string().max(80), name: extensionName, enabled: z.boolean(),
  transport: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("http"), url: z.string().trim().url().max(2048) }),
    z.strictObject({ type: z.literal("stdio"), command: z.string().trim().min(1).max(2048), args: z.array(z.string().max(2048)).max(32) }),
  ]),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error("Некорректные параметры Orbit.");
  return result.data;
}

function registerIPC(
  account: Auth, worker: ReturnType<typeof createWorkerClient>, dataDir: string, oauthVault: ReturnType<typeof createMcpOAuthVault>,
) {
  const layout = createLayoutHandlers(dataDir, {
    identity: () => verifiedOwner(account), accessToken: async () => accessToken(await signedIn()),
  });
  let choosingFile = false;
  let checkingAgent = false;
  const authorizations = new Map<string, { ownerId: string; abort: AbortController }>();
  const authorizationKey = (ownerId: string, id: string) => JSON.stringify([ownerId, id]);

  function cancelMcpOAuthAttempts(ownerId?: string) {
    for (const attempt of authorizations.values()) {
      if (!ownerId || ownerId === attempt.ownerId) attempt.abort.abort();
    }
  }

  async function signedIn() {
    const ownerId = await verifiedOwner(account);
    if (!ownerId) throw new Error("Войдите в ChatGPT, чтобы продолжить.");
    return ownerId;
  }

  async function accessToken(ownerId: string) {
    if (signingOut || quitting) throw new Error("Аккаунт Orbit изменился.");
    const epoch = authEpoch;
    const token = await account.accessToken().catch(async error => {
      if (authEpoch === epoch && !signingOut && !quitting && await account.identity().catch(() => undefined) === null) {
        suspendedOwners.add(ownerId);
        await worker.request("cancelOwner", { ownerId, disconnect: true }).catch(() => undefined);
      }
      throw error;
    });
    if (await verifiedOwner(account) !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
    return token;
  }

  async function choosePath(owner: BrowserWindow, options: OpenDialogOptions) {
    if (choosingFile) return undefined;
    choosingFile = true;
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(owner, options);
      return canceled ? undefined : filePaths[0];
    } finally {
      choosingFile = false;
    }
  }

  const canvas = createCanvasBridge({
    worker, directory, dataDir,
    async identity() {
      if (signingOut || quitting) throw new Error("Аккаунт Orbit изменился.");
      return await verifiedOwner(account) ?? "signed-out";
    },
    legacy: async () => (await layout.layout()).active.layout,
    chooseImage: owner => choosePath(owner, { title: "Выбрать фоновое изображение", properties: ["openFile"],
      filters: [{ name: "Изображение PNG", extensions: ["png"] }] }),
  });

  function openFile(owner: BrowserWindow, title: string, extensions: string[]) {
    return choosePath(owner, {
      title, properties: ["openFile"], filters: [{ name: extensions.join(", ").toUpperCase(), extensions }],
    });
  }

  async function cancelCurrentOwner() {
    const ownerId = await verifiedOwner(account);
    if (ownerId) await worker.request("cancelOwner", { ownerId });
  }

  async function removeReplacedMarker(ownerId: string, id: string, marker?: string) {
    if (!marker) return;
    try {
      const current = await worker.request("getMcpOAuthMarker", { ownerId, id });
      if (current !== marker) await oauthVault.remove(ownerId, marker);
    } catch {
      // Keep a sealed record on an indeterminate worker outcome so active grants remain recoverable.
    }
  }

  const handlers: Record<string, (owner: BrowserWindow, ...args: unknown[]) => unknown> = {
    ...canvas.handlers,
    runtime: async () => ({ electron: process.versions.electron, ...await worker.request("runtime", null) }),
    async probeDocument(owner) {
      const path = await openFile(owner, "Проверка чтения документа", ["pdf", "md", "txt"]);
      return path ? worker.request("probeDocument", path) : null;
    },
    session: () => account.session(),
    async signIn(_owner, input) {
      const options = parseAuthOptions(input);
      const epoch = authEpoch;
      const previousOwner = await account.identity();
      if (signingOut || authEpoch !== epoch) throw new Error("Дождитесь выхода из аккаунта Orbit.");
      const state = await account.signIn(options);
      const ownerId = await account.identity();
      if (previousOwner && previousOwner !== ownerId) {
        suspendedOwners.add(previousOwner);
        cancelMcpOAuthAttempts(previousOwner);
        layout.cancelAllProposals();
        await worker.request("cancelOwner", { ownerId: previousOwner, disconnect: true }).catch(() => undefined);
      }
      if (signingOut || authEpoch !== epoch || !ownerId || !state.authenticated) throw new Error("Аккаунт Orbit изменился.");
      canvas.close();
      await worker.request("activateOwner", { ownerId });
      if (signingOut || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
      suspendedOwners.delete(ownerId);
      return state;
    },
    async signOut() {
      if (signingOut) throw new Error("Выход из аккаунта Orbit уже выполняется.");
      signingOut = true;
      authEpoch++;
      canvas.close();
      cancelMcpOAuthAttempts();
      layout.cancelAllProposals();
      try {
        const ownerId = await account.identity();
        if (ownerId) suspendedOwners.add(ownerId);
        const disconnected = ownerId
          ? worker.request("cancelOwner", { ownerId, disconnect: true }).catch(() => undefined)
          : undefined;
        try { return await account.signOut(); }
        finally { await disconnected; }
      } finally {
        signingOut = false;
      }
    },
    models: async () => worker.request("models", await accessToken(await signedIn())),
    async probeAgent(_owner, input) {
      const model = parse(modelSchema, input);
      if (checkingAgent) throw new Error("Проверка модели уже выполняется.");
      checkingAgent = true;
      try {
        return await worker.request("probeAgent", { accessToken: await accessToken(await signedIn()), model });
      } finally {
        checkingAgent = false;
      }
    },
    listChats: async () => worker.request("listChats", { ownerId: await signedIn() }),
    createChat: async () => worker.request("createChat", { ownerId: await signedIn() }),
    getChat: async (_owner, input) => worker.request("getChat", { ownerId: await signedIn(), chatId: parse(idSchema, input) }),
    setChatPinned: async (_owner, input, pinned) => worker.request("setChatPinned", {
      ownerId: await signedIn(), chatId: parse(idSchema, input), pinned: parse(z.boolean(), pinned),
    }),
    async attachDocument(owner, input) {
      const ownerId = await signedIn();
      const chatId = parse(idSchema, input);
      await worker.request("getChat", { ownerId, chatId });
      const filePath = await choosePath(owner, {
        title: "Добавить документ", properties: ["openFile"],
        filters: [{ name: "PDF, Markdown, TXT, CSV", extensions: ["pdf", "md", "txt", "csv"] }],
        message: "Orbit индексирует файл на Mac. Найденные фрагменты могут передаваться модели при ответе.",
      });
      if (!filePath) return null;
      if (await signedIn() !== ownerId) throw new Error("Аккаунт Orbit изменился.");
      return worker.request("attachDocument", { ownerId, chatId, filePath });
    },
    async attachDroppedDocuments(_owner, input, payload): Promise<DroppedDocumentsResult> {
      const ownerId = await signedIn();
      const epoch = authEpoch;
      const chatId = parse(idSchema, input);
      const paths = parse(droppedPaths, payload);
      await worker.request("getChat", { ownerId, chatId });
      const result: DroppedDocumentsResult = { added: [], rejected: [] };
      for (const filePath of paths) {
        if (await signedIn() !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
        try {
          result.added.push(await worker.request("attachDocument", { ownerId, chatId, filePath }));
        } catch (error) {
          result.rejected.push({ name: basename(filePath) || "Файл", message: error instanceof Error ? error.message : "Не удалось добавить файл." });
        }
      }
      return result;
    },
    async chooseProjectFolder(owner, input) {
      const epoch = authEpoch;
      const ownerId = await signedIn();
      const chatId = parse(idSchema, input);
      const chat = await worker.request("getChat", { ownerId, chatId });
      if (chat.activeRunId) throw new Error("Остановите ответ, чтобы изменить рабочую папку.");
      const path = await choosePath(owner, { title: "Выбрать рабочую папку Orbit", properties: ["openDirectory", "dontAddToRecent"] });
      if (!path) return null;
      if (await verifiedOwner(account) !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
      return worker.request("setProjectFolder", { ownerId, chatId, path });
    },
    clearProjectFolder: async (_owner, input) => worker.request("clearProjectFolder", {
      ownerId: await signedIn(), chatId: parse(idSchema, input),
    }),
    applyProjectEdit: async (_owner, input, id) => worker.request("applyProjectEdit", {
      ownerId: await signedIn(), chatId: parse(idSchema, input), id: parse(idSchema, id),
    }),
    discardProjectEdit: async (_owner, input, id) => worker.request("discardProjectEdit", {
      ownerId: await signedIn(), chatId: parse(idSchema, input), id: parse(idSchema, id),
    }),
    async startRun(_owner, input, payload) {
      const ownerId = await signedIn();
      const chatId = parse(idSchema, input);
      const request = parse(runRequest, payload);
      await canvas.read(ownerId);
      return worker.request("startRun", { ownerId, chatId, request, accessToken: await accessToken(ownerId) });
    },
    async retryRun(_owner, chat, sourceRun, request) {
      const ownerId = await signedIn();
      const chatId = parse(idSchema, chat);
      const runId = parse(idSchema, sourceRun);
      const requestId = parse(idSchema, request);
      return worker.request("retryRun", { ownerId, chatId, runId, requestId, accessToken: await accessToken(ownerId) });
    },
    cancelRun: async (_owner, input) => worker.request("cancelRun", { ownerId: await signedIn(), runId: parse(idSchema, input) }),
    runEvents: async (_owner, input, offset) => worker.request("runEvents", {
      ownerId: await signedIn(), runId: parse(idSchema, input), after: parse(z.number().int().min(0).optional(), offset),
    }),
    async openSource(_owner, input) {
      const url = URL.parse(parse(z.string().max(8192), input));
      if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("Orbit открывает только подтверждённые веб-источники.");
      }
      const usage = (await account.session()).usageUrl;
      if (url.href !== usage && !await worker.request("sourceAllowed", { ownerId: await signedIn(), url: url.href })) {
        throw new Error("Веб-источник не найден в истории аккаунта.");
      }
      await shell.openExternal(url.href);
    },
    extensions: async () => worker.request("extensions", { ownerId: await signedIn() }),
    async importSkill(owner) {
      const ownerId = await signedIn();
      const path = await openFile(owner, "Подключить SKILL.md", ["md"]);
      if (await signedIn() !== ownerId) throw new Error("Аккаунт Orbit изменился.");
      return path ? worker.request("importSkill", { ownerId, path }) : worker.request("extensions", { ownerId });
    },
    async previewSkillImport(owner) {
      const ownerId = await signedIn();
      const directory = await choosePath(owner, { title: "Выбрать папку скиллов", properties: ["openDirectory", "showHiddenFiles"] });
      if (!directory) return null;
      if (await signedIn() !== ownerId) throw new Error("Аккаунт Orbit изменился.");
      return worker.request("previewSkillImport", { ownerId, directory });
    },
    applySkillImport: async (_owner, id, names) => worker.request("applySkillImport", {
      ownerId: await signedIn(), id: parse(idSchema, id), names: parse(z.array(extensionName).min(1).max(64), names),
    }),
    setSkill: async (_owner, name, enabled) => worker.request("setSkill", {
      ownerId: await signedIn(), name: parse(extensionName, name), enabled: parse(z.boolean(), enabled),
    }),
    readSkillScript: async (_owner, name, path, digest) => worker.request("readSkillScript", {
      ownerId: await signedIn(), name: parse(extensionName, name), path: parse(scriptPath, path), digest: parse(scriptDigest, digest),
    }),
    setSkillScript: async (_owner, name, path, digest, approved) => worker.request("setSkillScript", {
      ownerId: await signedIn(), name: parse(extensionName, name), path: parse(scriptPath, path), digest: parse(scriptDigest, digest),
      approved: parse(z.boolean(), approved),
    }),
    deleteSkill: async (_owner, name) => worker.request("deleteSkill", { ownerId: await signedIn(), name: parse(extensionName, name) }),
    async saveMcp(_owner, input, credential) {
      const epoch = authEpoch;
      const ownerId = await signedIn();
      const server = parse(serverConfig, input);
      authorizations.get(authorizationKey(ownerId, server.id))?.abort.abort();
      const previous = await worker.request("getMcpOAuthMarker", { ownerId, id: server.id });
      const sealed = credential == null ? credential : await credentialCodec.seal(ownerId, server, credential);
      if (await verifiedOwner(account) !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
      try { return await worker.request("saveMcp", { ownerId, server, credential: sealed }); }
      finally { await removeReplacedMarker(ownerId, server.id, previous); }
    },
    async deleteMcp(_owner, input) {
      const ownerId = await signedIn();
      const id = parse(extensionName, input);
      authorizations.get(authorizationKey(ownerId, id))?.abort.abort();
      const previous = await worker.request("getMcpOAuthMarker", { ownerId, id });
      if (await verifiedOwner(account) !== ownerId) throw new Error("Аккаунт Orbit изменился.");
      try { return await worker.request("deleteMcp", { ownerId, id }); }
      finally { await removeReplacedMarker(ownerId, id, previous); }
    },
    async connectMcpOAuth(_owner, input, client) {
      const epoch = authEpoch;
      const ownerId = await signedIn();
      const id = parse(extensionName, input);
      const clientId = parse(oauthClientId.optional(), client);
      const key = authorizationKey(ownerId, id);
      if (authorizations.has(key)) throw new Error("Вход в этот MCP-сервер уже выполняется.");
      const abort = new AbortController();
      authorizations.set(key, { ownerId, abort });
      let staged: string | undefined;
      async function ensureActive() {
        if (abort.signal.aborted) throw new Error("Вход в MCP отменён.");
        if (await verifiedOwner(account) !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
        if (abort.signal.aborted) throw new Error("Вход в MCP отменён.");
      }
      try {
        const { config, revision, oauthMarker: previous } = await worker.request("getMcpOAuthTarget", { ownerId, id });
        if (config.transport.type !== "http") throw new Error("Вход OAuth доступен для HTTP MCP.");
        await ensureActive();
        const authorization = await authorizeMcpOAuth({
          url: config.transport.url, clientId, signal: abort.signal,
          async openExternal(url) {
            await ensureActive();
            await shell.openExternal(url.href);
          },
        });
        await ensureActive();
        staged = await oauthVault.stash(ownerId, config, authorization);
        await ensureActive();
        const result = await worker.request("installMcpOAuth", {
          ownerId, id, url: config.transport.url, revision, marker: staged,
        });
        await removeReplacedMarker(ownerId, id, previous);
        return result;
      } catch (error) {
        await removeReplacedMarker(ownerId, id, staged);
        throw error;
      } finally {
        authorizations.delete(key);
      }
    },
    async cancelMcpOAuth(_owner, id) {
      authorizations.get(authorizationKey(await signedIn(), parse(extensionName, id)))?.abort.abort();
    },
    setMcpTool: async (_owner, id, name, enabled) => worker.request("setMcpTool", {
      ownerId: await signedIn(), id: parse(extensionName, id), name: parse(extensionName, name), enabled: parse(z.boolean(), enabled),
    }),
    portfolioRefreshList: async () => worker.request("portfolioRefreshList", { ownerId: await signedIn() }),
    portfolioRefreshSave: async (_owner, input) => worker.request("portfolioRefreshSave", {
      ownerId: await signedIn(), config: parse(portfolioRefreshConfig, input),
    }),
    portfolioRefreshRemove: async (_owner, id) => worker.request("portfolioRefreshRemove", {
      ownerId: await signedIn(), tabId: parse(idSchema, id),
    }),
    layout: () => layout.layout(),
  };

  const arities: Record<string, number> = { setMcpTool: 3, signIn: 1, probeAgent: 1, getChat: 1, setChatPinned: 2, attachDocument: 1,
    attachDroppedDocuments: 2,
    chooseProjectFolder: 1, clearProjectFolder: 1, applyProjectEdit: 2, discardProjectEdit: 2,
    startRun: 2, retryRun: 3, cancelRun: 1, runEvents: 2, openSource: 1, setSkill: 2, deleteSkill: 1, saveMcp: 2, deleteMcp: 1,
    connectMcpOAuth: 2, cancelMcpOAuth: 1,
    applySkillImport: 2, readSkillScript: 3, setSkillScript: 4,
    canvasPreview: 1, canvasApply: 1, canvasChange: 1, canvasComponent: 1, canvasImage: 2, canvasBackgroundStart: 1,
    canvasBackgroundFrame: 2, canvasBackgroundStop: 1, canvasMount: 3, canvasResize: 1,
    portfolioRefreshSave: 1, portfolioRefreshRemove: 1 };
  for (const [name, handle] of Object.entries(handlers)) {
    ipcMain.handle("orbit:" + name, async (event, ...args: unknown[]) => {
      const owner = trustedSender(event);
      if (!owner || args.length > (arities[name] ?? 0)) {
        return { ok: false, message: "Недопустимый запрос из окна Orbit." };
      }
      try {
        return { ok: true, value: await handle(owner, ...args) };
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "Не удалось завершить операцию." };
      }
    });
  }
  return { canvas, cancelCurrentOwner, cancelMcpOAuthAttempts };
}

function notifyPortfolio(event: PortfolioRefreshEvent) {
  if (!event.alerts.length || !Notification.isSupported()) return;
  const percent = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
  const lines = event.alerts.slice(0, 4).map(({ issuer, beforePct, afterPct, limitPct }) =>
    `${issuer} · ${percent.format(beforePct)}% → ${percent.format(afterPct)}%, лимит ${percent.format(limitPct)}%`);
  if (event.alerts.length > lines.length) lines.push(`Ещё эмитентов: ${event.alerts.length - lines.length}`);
  new Notification({ title: `Лимит портфеля · ${event.tabTitle}`, body: lines.join("\n") }).show();
}

function openWindow() {
  const browser = new BrowserWindow({
    title: "Orbit",
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 640,
    show: false,
    backgroundColor: "#f6f7f2",
    webPreferences: {
      preload: join(directory, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window = browser;
  browser.webContents.on("will-navigate", (event) => {
    if (event.url !== rendererUrl) event.preventDefault();
  });
  browser.webContents.on("will-attach-webview", (event) => event.preventDefault());
  browser.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  browser.once("ready-to-show", () => browser.show());
  browser.on("closed", () => {
    if (window === browser) { window = null; cancelLayoutProposals?.(); }
  });
  void browser.loadURL(rendererUrl).catch(() => {
    if (quitting || browser.isDestroyed()) return;
    dialog.showErrorBox("Orbit", "Не удалось открыть интерфейс приложения.");
    browser.close();
  });
  return browser;
}

function openSettings() {
  const browser = window ?? openWindow();
  function showSettings() {
    if (browser.isDestroyed() || browser.webContents.getURL() !== rendererUrl) return;
    browser.show();
    browser.webContents.send("orbit:settingsRequested");
  }
  if (browser.webContents.isLoadingMainFrame()) browser.webContents.once("did-finish-load", showSettings);
  else showSettings();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on("before-quit", (event) => {
    if (quitting || !worker) return;
    event.preventDefault();
    quitting = true;
    auth?.close();
    cancelMcpAuthorizations?.();
    cancelLayoutProposals?.();
    void worker.close().finally(() => app.quit());
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  void app.whenReady().then(async () => {
    await protocol.handle("orbit", serveRenderer);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const dataDir = app.getPath("userData");
    const account = await createDesktopAuth(dataDir);
    const oauthVault = createMcpOAuthVault(join(dataDir, "mcp-oauth"), safeStorage, refreshMcpOAuth);
    auth = account;
    worker = createWorkerClient(
      join(directory, "worker.mjs"), dataDir,
      message => {
        void verifiedOwner(account).then(current => {
          if (current !== message.ownerId) return;
          const owner = window && !window.isDestroyed() && window.webContents.getURL() === rendererUrl ? window : null;
          if (message.type === "portfolio.refresh") {
            if (owner && message.event.updated) controls.canvas.refreshTab(owner, current, message.event.rule.tabId);
            owner?.webContents.send("orbit:portfolioRefresh", message.event);
            notifyPortfolio(message.event);
          } else if (owner) {
            const { record } = message;
            if (record.event.type === "run.finished" && record.event.canvasTabId) {
              controls.canvas.refreshTab(owner, current, record.event.canvasTabId);
            }
            owner.webContents.send("orbit:runEvent", record);
          }
        }).catch(() => undefined);
      },
      async ({ ownerId, config, sealed }) => {
        const epoch = authEpoch;
        if (await verifiedOwner(account) !== ownerId) throw new Error("Аккаунт Orbit изменился.");
        const checked = parse(serverConfig, config);
        const credential = isMcpOAuthMarker(sealed)
          ? await oauthVault.access(ownerId, checked, sealed)
          : await credentialCodec.open(ownerId, checked, sealed);
        if (await verifiedOwner(account) !== ownerId || authEpoch !== epoch) throw new Error("Аккаунт Orbit изменился.");
        return credential;
      },
      () => verifiedOwner(account),
    );
    const controls = registerIPC(account, worker, dataDir, oauthVault);
    cancelMcpAuthorizations = controls.cancelMcpOAuthAttempts;
    cancelLayoutProposals = controls.canvas.close;
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: "appMenu", submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Настройки…", accelerator: "CommandOrControl+,", click: openSettings },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ] },
      { label: "Правка", submenu: [
        { label: "Отменить ввод", accelerator: "CommandOrControl+Z", click: () => { if (window?.webContents.isFocused()) window.webContents.undo(); } },
        { label: "Повторить ввод", accelerator: "CommandOrControl+Shift+Z", click: () => { if (window?.webContents.isFocused()) window.webContents.redo(); } },
        { type: "separator" },
        { label: "Вырезать", accelerator: "CommandOrControl+X", click: () => { if (window?.webContents.isFocused()) window.webContents.cut(); } },
        { label: "Копировать", accelerator: "CommandOrControl+C", click: () => { if (window?.webContents.isFocused()) window.webContents.copy(); } },
        { label: "Вставить", accelerator: "CommandOrControl+V", click: () => { if (window?.webContents.isFocused()) window.webContents.paste(); } },
        { label: "Выделить всё", accelerator: "CommandOrControl+A", click: () => { if (window?.webContents.isFocused()) window.webContents.selectAll(); } },
      ] },
      { label: "Orbit", submenu: [
        { label: "Остановить ответы", accelerator: "CommandOrControl+.", click: () => {
          void controls.cancelCurrentOwner().catch(() => undefined);
        } },
        { label: "Сбросить интерфейс", click: () => {
          const owner = window;
          if (owner) void controls.canvas.handlers.canvasChange(owner, "reset").then(state => {
            if (!owner.isDestroyed()) owner.webContents.send("orbit:canvasChanged", state);
          }).catch(() => undefined);
        } },
      ] },
      { role: "windowMenu" },
    ]));
    app.on("activate", () => { if (!window) openWindow(); });
    openWindow();
    const activeWorker = worker;
    void verifiedOwner(account).then(ownerId => {
      if (ownerId && !quitting) return activeWorker.request("activateOwner", { ownerId });
    }).catch(() => undefined);
  }).catch(() => {
    dialog.showErrorBox("Orbit", "Не удалось подготовить локальный профиль приложения.");
    app.quit();
  });
}
