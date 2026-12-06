import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Script } from "node:vm";
import { z } from "zod";
import { defaultCanvas, type CanvasChatState, type CanvasDesign, type CanvasDraft, type CanvasDraftRef, type CanvasState, type CanvasTheme, type CanvasWidgetState, type PortfolioRefreshDraft, type PortfolioRefreshSource } from "../../shared/canvas.js";
import { layoutComponents, type LayoutComponentKind, type OrbitLayout } from "../../shared/desktop.js";

const MAX_TABS = 6;
const MAX_MIGRATED_TABS = 11;
const MAX_VERSIONS = 20;
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_STATE_BYTES = 64 * 1024;
const MAX_STATE_DEPTH = 24;
const DRAFT_TTL = 20 * 60_000;
const color = z.string().regex(/^#[\da-f]{6}$/iu);
const identifier = z.string().regex(/^[\da-z:-]{1,64}$/iu);
const revision = z.number().int().nonnegative();
const title = z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}<>]+$/u)
  .refine(value => value.isWellFormed() && [...value].length <= 64);
const summary = z.string().trim().min(1).max(400).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const component = z.enum(Object.keys(layoutComponents) as LayoutComponentKind[]);
const themeSchema = z.strictObject({
  preset: z.enum(["paper", "graphite", "phosphor"]),
  colors: z.strictObject({ surface: color, ink: color, muted: color, accent: color, onAccent: color }).optional(),
});
const backgroundSchema = z.strictObject({
  color: color.optional(), assetId: z.uuid().optional(),
  program: z.string().trim().min(1).max(24 * 1024).optional(),
}).refine(value => Boolean(value.color || value.assetId || value.program)).nullable();
const scriptFields = {
  html: z.string().max(MAX_SOURCE_BYTES),
  css: z.string().max(MAX_SOURCE_BYTES),
  js: z.string().max(MAX_SOURCE_BYTES),
  stateVersion: z.number().int().positive().max(1_000_000_000),
  stateDescription: z.string().trim().min(1).max(2000).optional(),
  dataKind: z.literal("portfolio").optional(),
};
const tabSchema = z.strictObject({
  id: identifier, title, ...scriptFields,
  nativeComponent: component.optional(),
  legacyPanel: z.union([z.enum(["sessions", "settings", "trace", "sources", "extensions", "attachments", "signal"]),
    z.templateLiteral(["custom:", z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u)])]).optional(),
}).refine(value => !(value.nativeComponent && value.legacyPanel));
const refreshFields = {
  serverId: z.string().min(1).max(80),
  toolName: z.string().min(1).max(128),
  intervalSeconds: z.number().int().min(5).max(86_400),
  limitPct: z.number().gt(0).max(100),
};
const draftRefreshSchema = z.strictObject({ ...refreshFields, tabId: identifier, serverName: z.string().min(1) });

export const canvasDesignSchema = z.strictObject({
  theme: themeSchema, background: backgroundSchema, tabs: z.array(tabSchema).max(MAX_MIGRATED_TABS),
}).refine(value => new Set(value.tabs.map(tab => tab.id)).size === value.tabs.length);

export const canvasOperationSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("setTheme"), theme: themeSchema }),
  z.strictObject({ type: z.literal("setBackground"), background: backgroundSchema }),
  z.strictObject({ type: z.literal("createTab"), title, ...scriptFields, refresh: z.strictObject(refreshFields).optional() }),
  z.strictObject({ type: z.literal("renameTab"), id: identifier, title }),
  z.strictObject({ type: z.literal("moveTab"), id: identifier, index: revision.max(MAX_MIGRATED_TABS - 1) }),
  z.strictObject({ type: z.literal("deleteTab"), id: identifier }),
  z.strictObject({ type: z.literal("replaceTabContent"), id: identifier, ...scriptFields }),
]);

const operationsSchema = z.array(canvasOperationSchema).min(1).max(14);
const draftSchema = z.strictObject({ id: z.uuid(), baseRev: revision, design: canvasDesignSchema, summary,
  portfolioRefresh: z.array(draftRefreshSchema).min(1).max(MAX_TABS).optional() });

export class CanvasValidationError extends Error {
  constructor(message: string, readonly repairHint = message) { super(message); }
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new CanvasValidationError("Недопустимое изменение оформления. Проверьте поля и допустимые значения.");
  return parsed.data;
}

function luma(hex: string) {
  const channels = [1, 3, 5].map(offset => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function checkTheme({ colors }: CanvasTheme) {
  if (!colors) return;
  const { surface, ink, muted, accent, onAccent } = colors;
  for (const [foreground, background] of [[ink, surface], [muted, surface], [accent, surface], [onAccent, accent]]) {
    const a = luma(foreground), b = luma(background);
    if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 4.5) {
      throw new CanvasValidationError("Выберите цвета с контрастом текста не ниже 4,5:1.");
    }
  }
}

function checkSources(design: CanvasDesign) {
  checkTheme(design.theme);
  if (design.background?.program) {
    if (Buffer.byteLength(design.background.program) > 24 * 1024) throw new CanvasValidationError("Размер программы фона превышает 24 КиБ.");
    compile(design.background.program);
  }
  for (const { html, css, js } of design.tabs) {
    if (Buffer.byteLength(html) + Buffer.byteLength(css) + Buffer.byteLength(js) > MAX_SOURCE_BYTES) {
      throw new CanvasValidationError("Размер кода вкладки превышает 64 КиБ.");
    }
    if (js) compile(js);
  }
}

function compile(source: string) {
  try { new Script(source); }
  catch { throw new CanvasValidationError("JavaScript содержит синтаксическую ошибку."); }
}

function nextDesign(current: CanvasDesign, input: unknown, portfolioSources: PortfolioRefreshSource[]) {
  const parsed = operationsSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map(issue => {
      const path = issue.path.map(key => typeof key === "number" ? `[${key}]` : `.${String(key)}`).join("");
      const problem = issue.code === "unrecognized_keys" ? "удалите лишние поля" : "проверьте обязательные поля, тип и допустимое значение";
      return `operations${path}: ${problem}`;
    });
    throw new CanvasValidationError("Недопустимое изменение оформления. Проверьте поля и допустимые значения.", `${issues.join("; ")}.`);
  }
  const design = structuredClone(current);
  const portfolioRefresh: PortfolioRefreshDraft[] = [];
  for (const operation of parsed.data) {
    switch (operation.type) {
      case "setTheme": design.theme = operation.theme; break;
      case "setBackground": design.background = operation.background; break;
      case "createTab": {
        const { type, refresh, ...tab } = operation;
        if (design.tabs.length >= MAX_TABS) throw new CanvasValidationError("Достигнут лимит из шести вкладок.");
        const id = randomUUID();
        if (refresh) {
          if (tab.dataKind !== "portfolio") throw new CanvasValidationError("Автообновление из MCP доступно только для вкладки портфеля с dataKind portfolio.");
          const source = portfolioSources.find(item => item.serverId === refresh.serverId && item.toolName === refresh.toolName);
          if (!source) throw new CanvasValidationError("Выберите разрешённый источник из portfolioSources. Если подходящего источника нет, уберите поле refresh.");
          portfolioRefresh.push({ ...refresh, tabId: id, serverName: source.serverName });
        }
        design.tabs.push({ ...tab, id });
        break;
      }
      default: {
        const index = design.tabs.findIndex(tab => tab.id === operation.id);
        if (index < 0) throw new CanvasValidationError("Вкладка недоступна. Используйте её ID из текущего оформления.");
        const original = design.tabs[index];
        switch (operation.type) {
          case "renameTab": original.title = operation.title; break;
          case "moveTab":
            if (operation.index >= design.tabs.length) throw new CanvasValidationError("Положение вкладки недоступно.");
            design.tabs.splice(index, 1);
            design.tabs.splice(operation.index, 0, original);
            break;
          case "deleteTab": design.tabs.splice(index, 1); break;
          case "replaceTabContent": {
            const { id, html, css, js, stateVersion } = operation;
            const stateDescription = operation.stateDescription ??
              (stateVersion === original.stateVersion ? original.stateDescription : undefined);
            const dataKind = operation.dataKind ?? (stateVersion === original.stateVersion ? original.dataKind : undefined);
            design.tabs[index] = { id, html, css, js, stateVersion, title: original.title,
              ...(stateDescription === undefined ? {} : { stateDescription }), ...(dataKind ? { dataKind } : {}) };
            break;
          }
        }
      }
    }
  }
  checkSources(design);
  return { design, ...(portfolioRefresh.length ? { portfolioRefresh } : {}) };
}

export function canvasDesignFromLayout(layout: OrbitLayout): CanvasDesign {
  const tabs: CanvasDesign["tabs"] = [];
  for (const panel of layout.right.panels) {
    const name = panel.startsWith("custom:")
      ? layout.customPanels.find(item => `custom:${item.id}` === panel)?.title
      : Object.hasOwn(layoutComponents, panel) ? layoutComponents[panel as LayoutComponentKind].title : undefined;
    if (name) tabs.push({ id: `legacy:${panel}`, title: name.trim(), html: "", css: "", js: "", stateVersion: 1, legacyPanel: panel });
  }
  return { theme: { preset: layout.theme }, background: null, tabs };
}

type Head = { rev: number; cursor: number };
type DraftRow = { id: string; base_rev: number; design: string | null; summary: string; applied_rev: number | null;
  created_at: number; portfolio_refresh: string | null };
type PreparedTabData = { tabId: string; stateVersion: number; expectedVersion: number; encoded: string };

export class CanvasDataConflict extends Error {}

export function createCanvasStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_heads (owner TEXT PRIMARY KEY, rev INTEGER NOT NULL, cursor INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS canvas_versions (
      owner TEXT NOT NULL, position INTEGER NOT NULL, design TEXT NOT NULL CHECK (json_valid(design)),
      PRIMARY KEY (owner, position)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS canvas_drafts (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, chat_id TEXT, run_id TEXT UNIQUE,
      base_rev INTEGER NOT NULL, design TEXT CHECK (design IS NULL OR json_valid(design)), summary TEXT NOT NULL,
      created_at INTEGER NOT NULL, applied_rev INTEGER,
      portfolio_refresh TEXT CHECK (portfolio_refresh IS NULL OR json_valid(portfolio_refresh))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS canvas_drafts_by_chat ON canvas_drafts(owner, chat_id, created_at);
    CREATE TABLE IF NOT EXISTS canvas_tab_state (
      owner TEXT NOT NULL, tab_id TEXT NOT NULL, state_version INTEGER NOT NULL,
      version INTEGER NOT NULL, value TEXT NOT NULL CHECK (json_valid(value)),
      PRIMARY KEY (owner, tab_id, state_version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS canvas_tab_versions (
      owner TEXT NOT NULL, tab_id TEXT NOT NULL, state_version INTEGER NOT NULL,
      PRIMARY KEY (owner, tab_id)
    ) STRICT;
  `);
  const draftColumns = db.prepare("PRAGMA table_info(canvas_drafts)").all();
  if (!draftColumns.some(column => column.name === "portfolio_refresh")) {
    db.exec("ALTER TABLE canvas_drafts ADD COLUMN portfolio_refresh TEXT CHECK (portfolio_refresh IS NULL OR json_valid(portfolio_refresh))");
  }

  const head = db.prepare("SELECT rev, cursor FROM canvas_heads WHERE owner = ?");
  const version = db.prepare("SELECT design FROM canvas_versions WHERE owner = ? AND position = ?");
  const bounds = db.prepare("SELECT min(position) AS first, max(position) AS last FROM canvas_versions WHERE owner = ?");
  const start = db.prepare("INSERT INTO canvas_heads (owner, rev, cursor) VALUES (?, 0, 0)");
  const save = db.prepare("INSERT INTO canvas_versions (owner, position, design) VALUES (?, ?, ?)");
  const advance = db.prepare("UPDATE canvas_heads SET rev = rev + 1, cursor = ? WHERE owner = ?");
  const selectDraft = db.prepare("SELECT id, base_rev, design, summary, applied_rev, created_at, portfolio_refresh FROM canvas_drafts WHERE owner = ? AND id = ?");
  const saveDraft = db.prepare(`INSERT INTO canvas_drafts (id, owner, chat_id, run_id, base_rev, design, summary, created_at, portfolio_refresh)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const getState = db.prepare("SELECT value, version FROM canvas_tab_state WHERE owner = ? AND tab_id = ? AND state_version = ?");
  const writeState = db.prepare(`INSERT INTO canvas_tab_state (owner, tab_id, state_version, version, value) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (owner, tab_id, state_version) DO UPDATE SET version = excluded.version, value = excluded.value`);
  const latestTabVersion = db.prepare("SELECT state_version FROM canvas_tab_versions WHERE owner = ? AND tab_id = ?");
  const recordTabVersion = db.prepare(`INSERT INTO canvas_tab_versions (owner, tab_id, state_version) VALUES (?, ?, ?)
    ON CONFLICT (owner, tab_id) DO UPDATE SET state_version = max(state_version, excluded.state_version)`);

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try { const result = work(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  function currentHead(owner: string) {
    return head.get(owner) as Head | undefined;
  }

  function ensure(owner: string, seed: CanvasDesign) {
    const existing = currentHead(owner);
    if (existing) return existing;
    start.run(owner);
    save.run(owner, 0, JSON.stringify(seed));
    for (const tab of seed.tabs) recordTabVersion.run(owner, tab.id, tab.stateVersion);
    return { rev: 0, cursor: 0 };
  }

  function read(owner: string, seed?: CanvasDesign): CanvasState {
    let active = currentHead(owner);
    if (!active && seed) active = transaction(() => ensure(owner, parse(canvasDesignSchema, seed)));
    if (!active) return { rev: 0, design: structuredClone(defaultCanvas), canUndo: false, canRedo: false };
    const selected = version.get(owner, active.cursor) as { design: string };
    const { first, last } = bounds.get(owner) as { first: number; last: number };
    return { rev: active.rev, design: JSON.parse(selected.design) as CanvasDesign,
      canUndo: active.cursor > first, canRedo: active.cursor < last };
  }

  function append(owner: string, active: Head, design: CanvasDesign) {
    const next = active.cursor + 1;
    db.prepare("DELETE FROM canvas_versions WHERE owner = ? AND position > ?").run(owner, active.cursor);
    save.run(owner, next, JSON.stringify(design));
    for (const tab of design.tabs) recordTabVersion.run(owner, tab.id, tab.stateVersion);
    db.prepare("DELETE FROM canvas_versions WHERE owner = ? AND position <= ?").run(owner, next - MAX_VERSIONS);
    advance.run(next, owner);
    return read(owner);
  }

  function requireRevision(owner: string, expected: number) {
    const state = read(owner);
    if (state.rev !== expected) throw new Error("Черновик устарел. Создайте новый предпросмотр.");
    return state;
  }

  function tabStateVersionFloor(owner: string, tabId: string): number {
    const latest = latestTabVersion.get(owner, tabId) as { state_version: number } | undefined;
    return (latest?.state_version ?? 0) + 1;
  }

  function checkTabVersions(owner: string, before: CanvasDesign, after: CanvasDesign) {
    const activeVersions = new Map(before.tabs.map(tab => [tab.id, tab.stateVersion]));
    for (const tab of after.tabs) {
      if (activeVersions.get(tab.id) === tab.stateVersion) continue;
      const minimum = tabStateVersionFloor(owner, tab.id);
      if (tab.stateVersion < minimum) {
        throw new CanvasValidationError(`Для вкладки «${tab.title}» укажите stateVersion не ниже ${minimum}.`,
          "При несовместимом изменении формата данных используйте minNewStateVersion из текущего оформления.");
      }
    }
  }

  function getDraft(owner: string, id: string): DraftRow {
    const row = selectDraft.get(owner, id) as DraftRow | undefined;
    if (!row || (row.applied_rev === null && Date.now() - row.created_at >= DRAFT_TTL)) {
      throw new Error("Черновик недоступен. Создайте новый предпросмотр.");
    }
    return row;
  }

  function writeDraft(owner: string, chatId: string | null, runId: string | null, draft: CanvasDraft) {
    const item = parse(draftSchema, draft);
    checkSources(item.design);
    const now = Date.now();
    db.prepare("DELETE FROM canvas_drafts WHERE owner = ? AND applied_rev IS NULL AND created_at <= ?").run(owner, now - DRAFT_TTL);
    saveDraft.run(item.id, owner, chatId, runId, item.baseRev, JSON.stringify(item.design), item.summary, now,
      item.portfolioRefresh ? JSON.stringify(item.portfolioRefresh) : null);
  }

  function getTabState(owner: string, tabId: string, stateVersion: number): CanvasWidgetState {
    const row = getState.get(owner, tabId, stateVersion) as { value: string; version: number } | undefined;
    return row ? { value: JSON.parse(row.value) as unknown, version: row.version } : { value: null, version: 0 };
  }

  function readTabData(owner: string, tabId: string): CanvasChatState {
    const tab = read(owner).design.tabs.find(candidate => candidate.id === tabId);
    if (!tab || tab.legacyPanel || tab.nativeComponent) throw new CanvasDataConflict("Пользовательская вкладка недоступна.");
    return { title: tab.title, stateVersion: tab.stateVersion,
      ...(tab.stateDescription === undefined ? {} : { stateDescription: tab.stateDescription }),
      ...(tab.dataKind ? { dataKind: tab.dataKind } : {}),
      ...getTabState(owner, tabId, tab.stateVersion) };
  }

  function checkTabData(owner: string, { tabId, stateVersion, expectedVersion }: Omit<PreparedTabData, "encoded">) {
    const current = readTabData(owner, tabId);
    if (current.stateVersion !== stateVersion || current.version !== expectedVersion) {
      throw new CanvasDataConflict("Данные вкладки изменились. Прочитайте их снова.");
    }
  }

  function saveTabState(owner: string, tabId: string, stateVersion: number, version: number, encoded: string) {
    writeState.run(owner, tabId, stateVersion, version, encoded);
    return { version };
  }

  return {
    read,

    prepare(owner: string, baseRev: number, operations: unknown, label: string, portfolioSources: PortfolioRefreshSource[] = []): CanvasDraft {
      const state = requireRevision(owner, baseRev);
      const prepared = nextDesign(state.design, operations, portfolioSources);
      checkTabVersions(owner, state.design, prepared.design);
      return { id: randomUUID(), baseRev, ...prepared, summary: parse(summary, label) };
    },

    prepareComponent(owner: string, kind: unknown): CanvasDraft {
      const type = parse(component, kind);
      const { rev, design } = read(owner);
      if (design.tabs.length >= MAX_TABS) throw new Error("Достигнут лимит из шести вкладок.");
      const name = layoutComponents[type].title;
      design.tabs.push({ id: randomUUID(), title: name, html: "", css: "", js: "", stateVersion: 1, nativeComponent: type });
      return { id: randomUUID(), baseRev: rev, design, summary: `Добавить вкладку «${name}»` };
    },

    commitDraft(owner: string, chatId: string, runId: string, draft: CanvasDraft) {
      const run = db.prepare("SELECT 1 FROM runs WHERE id = ? AND chat_id = ? AND owner_id = ? AND status = 'completed'")
        .get(runId, chatId, owner);
      if (!run) throw new Error("Черновик доступен после завершения ответа.");
      writeDraft(owner, chatId, runId, draft);
    },

    commitLocalDraft(owner: string, draft: CanvasDraft) {
      transaction(() => writeDraft(owner, null, null, draft));
    },

    draftRefs(owner: string, chatId: string): Record<string, CanvasDraftRef> {
      const draftRows = db.prepare(`SELECT id, run_id, summary FROM canvas_drafts
        WHERE owner = ? AND chat_id = ? AND base_rev = ? AND applied_rev IS NULL AND created_at > ?`)
        .all(owner, chatId, read(owner).rev, Date.now() - DRAFT_TTL) as { id: string; run_id: string; summary: string }[];
      return Object.fromEntries(draftRows.map(draft => [draft.run_id, { id: draft.id, summary: draft.summary }]));
    },

    preview(owner: string, id: string): CanvasDraft {
      const draft = getDraft(owner, id);
      if (draft.design === null) throw new Error("Черновик уже применён.");
      requireRevision(owner, draft.base_rev);
      return { id: draft.id, baseRev: draft.base_rev, design: JSON.parse(draft.design) as CanvasDesign, summary: draft.summary,
        ...(draft.portfolio_refresh === null ? {} : { portfolioRefresh: JSON.parse(draft.portfolio_refresh) as PortfolioRefreshDraft[] }) };
    },

    pendingPortfolioRefresh(owner: string, id: string): PortfolioRefreshDraft[] {
      const draft = getDraft(owner, id);
      if (draft.applied_rev !== null) return [];
      requireRevision(owner, draft.base_rev);
      return draft.portfolio_refresh === null ? [] : JSON.parse(draft.portfolio_refresh) as PortfolioRefreshDraft[];
    },

    apply(owner: string, id: string, install?: (db: DatabaseSync, rules: PortfolioRefreshDraft[]) => void): CanvasState {
      return transaction(() => {
        const draft = getDraft(owner, id);
        if (draft.applied_rev !== null) return read(owner);
        if (draft.design === null) throw new Error("Черновик недоступен. Создайте новый предпросмотр.");
        const active = ensure(owner, defaultCanvas);
        if (active.rev !== draft.base_rev) throw new Error("Черновик устарел. Создайте новый предпросмотр.");
        const design = parse(canvasDesignSchema, JSON.parse(draft.design));
        checkSources(design);
        checkTabVersions(owner, read(owner).design, design);
        const state = append(owner, active, design);
        if (draft.portfolio_refresh !== null) {
          if (!install) throw new Error("Не удалось включить автообновление портфеля.");
          install(db, JSON.parse(draft.portfolio_refresh) as PortfolioRefreshDraft[]);
        }
        db.prepare("UPDATE canvas_drafts SET applied_rev = ?, design = NULL, portfolio_refresh = NULL WHERE id = ?").run(state.rev, id);
        return state;
      });
    },

    change(owner: string, action: "undo" | "redo" | "reset"): CanvasState {
      return transaction(() => {
        const active = ensure(owner, defaultCanvas);
        if (action === "reset") return append(owner, active, defaultCanvas);
        const cursor = active.cursor + (action === "undo" ? -1 : 1);
        if (version.get(owner, cursor)) advance.run(cursor, owner);
        return read(owner);
      });
    },

    getTabState,
    tabStateVersionFloor,
    readTabData,

    prepareTabData(owner: string, tabId: string, stateVersion: number, expectedVersion: number, value: unknown): PreparedTabData {
      const update = { tabId, stateVersion, expectedVersion, encoded: encodeState(value) };
      checkTabData(owner, update);
      return update;
    },

    commitTabData(owner: string, update: PreparedTabData) {
      // Called in the same SQLite transaction as the successful chat response.
      checkTabData(owner, update);
      saveTabState(owner, update.tabId, update.stateVersion, update.expectedVersion + 1, update.encoded);
      return update.tabId;
    },

    setTabState(owner: string, tabId: string, stateVersion: number, expectedVersion: number, value: unknown): { version: number } {
      const encoded = encodeState(value);
      return transaction(() => {
        if (!read(owner).design.tabs.some(tab => tab.id === tabId && tab.stateVersion === stateVersion)) {
          throw new Error("Вкладка недоступна.");
        }
        const previous = getTabState(owner, tabId, stateVersion);
        if (previous.version !== expectedVersion) throw new Error("Состояние уже изменилось. Обновите вкладку.");
        return saveTabState(owner, tabId, stateVersion, previous.version + 1, encoded);
      });
    },
  };
}

function encodeState(value: unknown): string {
  const tooLarge = "Размер состояния превышает 64 КиБ.";
  let bytes = 0;

  function count(size: number) {
    bytes += size;
    if (bytes > MAX_STATE_BYTES) throw new Error(tooLarge);
  }

  function validate(item: unknown, depth: number) {
    const invalid = "Состояние вкладки должно быть значением JSON с вложенностью до 24 уровней.";
    if (depth > MAX_STATE_DEPTH) throw new Error(invalid);
    count(1);
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return;
    if (typeof item === "string") {
      count(Buffer.byteLength(item));
      return;
    }
    if (Array.isArray(item)) {
      if (item.length > MAX_STATE_BYTES) throw new Error(tooLarge);
      for (const entry of item as unknown[]) validate(entry, depth + 1);
      return;
    }
    if (typeof item !== "object") throw new Error(invalid);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new Error(invalid);
    for (const [key, entry] of Object.entries(item)) {
      count(Buffer.byteLength(key));
      validate(entry, depth + 1);
    }
  }

  validate(value, 0);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > MAX_STATE_BYTES) throw new Error(tooLarge);
  return encoded;
}
