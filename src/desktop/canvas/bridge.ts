import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeImage, type BrowserWindow } from "electron";
import { z } from "zod";
import { canvasAppearance } from "../../shared/canvas-appearance.js";
import type { CanvasDesign } from "../../shared/canvas.js";
import { layoutComponents, type LayoutComponentKind, type OrbitLayout } from "../../shared/desktop.js";
import type { createWorkerClient } from "../worker/client.js";
import { backgroundInput, createBackground } from "./background.js";
import { createCanvasGuests } from "./guest.js";
import { canvasDesignFromLayout } from "./store.js";

const uuid = z.uuid();
const optionalID = uuid.nullish();
const rectangle = z.strictObject({
  x: z.number().int().min(0).max(8192), y: z.number().int().min(0).max(8192),
  width: z.number().int().min(0).max(8192), height: z.number().int().min(0).max(8192),
});
const maxImage = 8 * 1024 * 1024;

export function createCanvasBridge({ worker, directory, dataDir, identity, legacy, chooseImage }: {
  worker: ReturnType<typeof createWorkerClient>; directory: string; dataDir: string;
  identity(): Promise<string>; legacy(): Promise<OrbitLayout>;
  chooseImage(window: BrowserWindow): Promise<string | undefined>;
}) {
  const animations = new Map<BrowserWindow, { id: string; ownerId: string; runner: ReturnType<typeof createBackground> }>();
  let generation = 0;
  let guestGeneration = 0;
  let verifiedTabs: { ownerId: string; draftId: string; ids: Set<string> } | undefined;
  const seeded = new Set<string>();
  const guests = createCanvasGuests({
    preloadPath: join(directory, "canvas-guest-preload.cjs"),
    readState: (ownerId, tabId, stateVersion) => worker.request("canvasGetTabState", { ownerId, tabId, stateVersion }),
    writeState: (ownerId, tabId, stateVersion, expectedVersion, value) => worker.request("canvasSetTabState", { ownerId, tabId, stateVersion, expectedVersion, value }),
    isCurrent: async (_window, mount) => await identity() === mount.ownerId,
    onFailure: (window, message) => {
      if (!window.isDestroyed()) window.webContents.send("orbit:canvasGuestFailed", message);
    },
  });

  async function checkOwner(ownerId: string) {
    if (await identity() !== ownerId) throw new Error("Аккаунт Orbit изменился.");
  }

  async function read(ownerId: string) {
    const seed = seeded.has(ownerId) ? undefined : canvasDesignFromLayout(await legacy());
    await checkOwner(ownerId);
    const state = await worker.request("canvasRead", { ownerId, ...(seed ? { seed } : {}) });
    await checkOwner(ownerId);
    seeded.add(ownerId);
    return state;
  }

  async function requestedDesign(ownerId: string, value: unknown) {
    const draftId = optionalID.parse(value) ?? undefined;
    if (draftId) {
      const { design, baseRev: revision } = await worker.request("canvasPreview", { ownerId, id: draftId });
      await checkOwner(ownerId);
      return { design, revision, draftId };
    }
    const { design, rev: revision } = await read(ownerId);
    return { design, revision, draftId };
  }

  const imageDirectory = (ownerId: string) => join(dataDir, "canvas-assets", createHash("sha256").update(ownerId).digest("hex"));
  const imagePath = (ownerId: string, id: string) => join(imageDirectory(ownerId), uuid.parse(id) + ".png");
  async function verifyBackground(ownerId: string, design: CanvasDesign) {
    const asset = design.background?.assetId;
    if (asset) await readFile(imagePath(ownerId, asset));
    const program = design.background?.program;
    if (!program) return;
    const runner = createBackground(program);
    try { await runner.frame({ elapsedMs: 0, viewport: { width: 900, height: 640 } }); }
    finally { runner.close(); }
  }

  function closeBackground(window: BrowserWindow) {
    animations.get(window)?.runner.close();
    animations.delete(window);
  }

  function close() {
    generation++;
    guestGeneration++;
    verifiedTabs = undefined;
    guests.closeAll();
    for (const window of animations.keys()) closeBackground(window);
  }

  return {
    read, close,
    refreshTab: guests.refreshTab,
    handlers: {
      canvasRead: async () => read(await identity()),
      canvasPreview: async (_window: BrowserWindow, input: unknown) => {
        const ownerId = await identity();
        const draft = await worker.request("canvasPreview", { ownerId, id: uuid.parse(input) });
        await verifyBackground(ownerId, draft.design);
        await checkOwner(ownerId);
        return draft;
      },
      canvasApply: async (_window: BrowserWindow, input: unknown) => {
        const ownerId = await identity();
        const id = uuid.parse(input);
        const draft = await worker.request("canvasPreview", { ownerId, id });
        const before = await read(ownerId);
        for (const tab of draft.design.tabs) {
          if (tab.legacyPanel || tab.nativeComponent || before.design.tabs.some(old =>
            old.id === tab.id && old.stateVersion === tab.stateVersion && old.html === tab.html && old.css === tab.css && old.js === tab.js)) continue;
          if (verifiedTabs?.ownerId !== ownerId || verifiedTabs.draftId !== id || !verifiedTabs.ids.has(tab.id)) {
            throw new Error("Откройте изменённые холсты для проверки.");
          }
        }
        await verifyBackground(ownerId, draft.design);
        await checkOwner(ownerId);
        const applied = await worker.request("canvasApply", { ownerId, id });
        close();
        return applied;
      },
      canvasChange: async (_window: BrowserWindow, input: unknown) => {
        const ownerId = await identity();
        const before = await read(ownerId);
        const action = z.enum(["undo", "redo", "reset"]).parse(input);
        const changed = await worker.request("canvasChange", { ownerId, action });
        if (changed.rev !== before.rev) close();
        return changed;
      },
      canvasComponent: async (_window: BrowserWindow, input: unknown) => {
        if (typeof input !== "string" || !Object.hasOwn(layoutComponents, input)) throw new Error("Компонент не найден.");
        const ownerId = await identity();
        await read(ownerId);
        return worker.request("canvasComponent", { ownerId, kind: input as LayoutComponentKind });
      },
      canvasImportBackground: async (window: BrowserWindow) => {
        const ownerId = await identity();
        await read(ownerId);
        const path = await chooseImage(window);
        if (!path) return null;
        await checkOwner(ownerId);
        const file = await open(path, "r");
        let buffer: Buffer;
        try {
          const bytes = Buffer.alloc(maxImage + 1);
          const info = await file.stat();
          if (!info.isFile() || info.size > maxImage) throw new Error("Выберите PNG до 8 МиБ.");
          const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
          buffer = bytes.subarray(0, bytesRead);
        } finally { await file.close(); }
        if (buffer.length < 24 || buffer.length > maxImage || buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
            buffer.toString("ascii", 12, 16) !== "IHDR" || !buffer.readUInt32BE(16) || !buffer.readUInt32BE(20) ||
            buffer.readUInt32BE(16) > 4096 || buffer.readUInt32BE(20) > 4096) throw new Error("Выберите PNG размером до 4096 × 4096.");
        const image = nativeImage.createFromBuffer(buffer);
        if (image.isEmpty()) throw new Error("PNG не удалось прочитать.");
        const png = image.toPNG();
        if (png.length > maxImage) throw new Error("PNG после проверки превышает 8 МиБ.");
        await checkOwner(ownerId);
        const assetId = randomUUID();
        await mkdir(imageDirectory(ownerId), { recursive: true, mode: 0o700 });
        await writeFile(imagePath(ownerId, assetId), png, { mode: 0o600, flag: "wx" });
        await checkOwner(ownerId);
        return worker.request("canvasLocalDraft", { ownerId, operations: [{ type: "setBackground", background: { assetId } }], summary: "Изображение на фоне" });
      },
      canvasImage: async (_window: BrowserWindow, input: unknown, preview: unknown) => {
        const ownerId = await identity();
        const id = uuid.parse(input);
        const { design } = await requestedDesign(ownerId, preview);
        if (design.background?.assetId !== id) throw new Error("Фоновое изображение недоступно.");
        const png = await readFile(imagePath(ownerId, id));
        await checkOwner(ownerId);
        return "data:image/png;base64," + png.toString("base64");
      },
      canvasBackgroundStart: async (window: BrowserWindow, preview: unknown) => {
        const version = ++generation;
        closeBackground(window);
        const ownerId = await identity();
        const { design } = await requestedDesign(ownerId, preview);
        if (!design.background?.program || version !== generation || window.isDestroyed()) return null;
        const id = randomUUID();
        animations.set(window, { id, ownerId, runner: createBackground(design.background.program) });
        return id;
      },
      canvasBackgroundFrame: async (window: BrowserWindow, id: unknown, payload: unknown) => {
        const active = animations.get(window);
        if (!active || active.id !== id) return null;
        const frame = await active.runner.frame(backgroundInput.parse(payload));
        await checkOwner(active.ownerId);
        return animations.get(window) === active ? frame : null;
      },
      canvasBackgroundStop: (window: BrowserWindow, id: unknown) => {
        if (animations.get(window)?.id === id) closeBackground(window);
      },
      canvasMount: async (window: BrowserWindow, id: unknown, preview: unknown, input: unknown) => {
        const view = ++guestGeneration;
        const ownerId = await identity();
        const { design, revision, draftId } = await requestedDesign(ownerId, preview);
        if (view !== guestGeneration || window.isDestroyed()) throw new Error("Предпросмотр холста уже закрыт.");
        const tab = design.tabs.find(tab => tab.id === uuid.parse(id));
        if (!tab || tab.legacyPanel || tab.nativeComponent) throw new Error("Холст недоступен.");
        await guests.mount(window, { tab, draftId, revision, ownerId, bounds: rectangle.parse(input),
          environment: { theme: design.theme.preset, locale: appLocale(), appearance: canvasAppearance(design.theme) } });
        if (view !== guestGeneration || window.isDestroyed()) throw new Error("Предпросмотр холста уже закрыт.");
        if (draftId) {
          await checkOwner(ownerId);
          if (view !== guestGeneration) throw new Error("Предпросмотр холста уже закрыт.");
          if (verifiedTabs?.ownerId !== ownerId || verifiedTabs.draftId !== draftId) verifiedTabs = { ownerId, draftId, ids: new Set() };
          verifiedTabs.ids.add(tab.id);
        }
      },
      canvasResize: (window: BrowserWindow, input: unknown) => guests.resize(window, rectangle.parse(input)),
      canvasFocus: (window: BrowserWindow) => guests.focus(window),
      canvasUnmount: (window: BrowserWindow) => { guestGeneration++; guests.close(window); },
    },
  };
}

function appLocale() { return Intl.DateTimeFormat().resolvedOptions().locale; }
