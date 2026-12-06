import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BrowserWindow } from "electron";
import { createLayoutHandlers } from "../src/desktop/layout/index.js";
import { createLayoutStore, defaultLayout } from "../src/desktop/layout/store.js";
import { defaultNavigation, type LayoutCustomPanel, type LayoutWidget, type OrbitLayout, type SignalArt } from "../src/shared/desktop.js";

async function profile() {
  const dir = await mkdtemp(join(tmpdir(), "orbit-layout-test-"));
  return { dir, close: () => rm(dir, { recursive: true, force: true }) };
}

const widget = (id: string, kind: LayoutWidget["kind"], children: string[] = [], sourceFilter: LayoutWidget["sourceFilter"] = "all"): LayoutWidget =>
  ({ id, kind, children, sourceFilter });
const deepNodes = (depth: number) => {
  const ids = ["content", ...Array.from({ length: depth - 1 }, (_, index) => `level-${index + 2}`)];
  return ids.map((id, index) => ids[index + 1] ? widget(id, "column", [ids[index + 1]]) : widget(id, "status"));
};
const fullNodes = (finalLeaves: number) => {
  const groups = ["a", "b", "c", "d"];
  return [widget("content", "row", groups), ...groups.flatMap((id) => {
    const children = Array.from({ length: 4 }, (_, index) => `${id}${index}`);
    return [widget(id, "column", children), ...children.flatMap((child) => {
      if (child !== "a0") return [widget(child, "signal")];
      const leaves = Array.from({ length: finalLeaves }, (_, index) => `leaf-${index}`);
      return [widget(child, "row", leaves), ...leaves.map((leaf) => widget(leaf, "trace"))];
    })];
  })];
};
const workPanel: LayoutCustomPanel = {
  id: "workbench", title: "Проект и источники", root: "content",
  nodes: [widget("reference", "sources", [], "documents"), widget("content", "column", ["details", "reference"]),
    widget("details", "row", ["context", "summary"]), widget("context", "workspace"),
    widget("summary", "column", ["health"]), widget("health", "status")],
};
const signalArt: SignalArt = {
  title: "Сигнал «Ровер»", lines: ["", "   .----.  ", "  /_o__o_\\  ", "     "],
};
const previousDefault: OrbitLayout = {
  schemaVersion: 3, theme: "graphite", density: "comfortable", ascii: "signal", textSize: "normal", inlineSignal: true,
  signalMotion: "responsive", signalGlyphs: "classic", customPanels: [],
  left: { mode: "stack", size: "narrow", panels: ["sessions"] },
  right: { mode: "tabs", size: "regular", panels: ["trace", "sources", "extensions"] },
  bottom: { mode: "stack", size: "regular", panels: [] },
};

test("migrates only the previous stock layout while keeping user versions and the redo branch", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const filename = join(dir, createHash("sha256").update("a").digest("hex") + ".json");
  const versions = [
    { label: "Исходный вид", layout: previousDefault },
    { label: "Мой прежний вид", layout: previousDefault },
    { label: "Исходный вид", layout: { ...previousDefault, signalArt } },
    { label: "Панель проекта", layout: {
      ...previousDefault, customPanels: [workPanel], bottom: { ...previousDefault.bottom, panels: ["custom:workbench"] },
    } },
  ];
  await writeFile(filename, JSON.stringify({ rev: 12, cursor: 1, versions }));

  const store = createLayoutStore(dir);
  assert.deepEqual(await store.read("a"), {
    active: { rev: 12, label: "Мой прежний вид", layout: previousDefault }, canUndo: true, canRedo: true,
  });
  assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), {
    rev: 12, cursor: 1, versions: [{ ...versions[0], layout: defaultLayout }, ...versions.slice(1)],
  });
  const stock = await createLayoutStore(dir).change("a", "undo");
  assert.equal(stock.active.layout.theme, "paper");
  assert.deepEqual(stock.active.layout.left.panels, []);
  assert.deepEqual(stock.active.layout.right, defaultLayout.right);
  assert.deepEqual((await store.change("a", "redo")).active.layout, previousDefault);
  assert.deepEqual((await store.change("a", "redo")).active.layout.signalArt, signalArt);
  assert.deepEqual((await store.change("a", "redo")).active.layout.customPanels, [workPanel]);
});

test("previews a library component without using the account plan, applies it and supports undo", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const events: unknown[] = [];
  const window = { isDestroyed: () => false, webContents: { send: (...args: unknown[]) => events.push(args) } } as unknown as BrowserWindow;
  const handlers = createLayoutHandlers(dir, {
    identity: async () => null,
    accessToken: async () => assert.fail("Local composition needs no token"),
  }, async () => assert.fail("Local composition calls no model"));

  for (const invalid of ["row", "composer", "__proto__", {}, null]) {
    await assert.rejects(() => handlers.previewLayoutComponent(window, invalid), /компонент/i);
  }
  const initial = await handlers.layout();
  const { panel, draft } = await handlers.previewLayoutComponent(window, "settings");
  assert.equal(panel, "custom:library-settings");
  assert.deepEqual(draft.layout.right.panels, [...initial.active.layout.right.panels, panel]);
  assert.deepEqual(draft.layout.customPanels, [{ id: "library-settings", title: "Настройки · виджет", root: "view", nodes: [widget("view", "settings")] }]);
  assert.deepEqual(await handlers.layout(), initial);
  assert.deepEqual(events, []);

  const applied = await handlers.applyLayout(window, draft.id);
  assert.deepEqual(applied.active.layout, draft.layout);
  assert.deepEqual(events, [["orbit:layoutChanged", applied]]);
  const repeat = await handlers.previewLayoutComponent(window, "settings");
  assert.equal(repeat.panel, panel);
  assert.deepEqual(repeat.draft.layout, applied.active.layout);
  assert.deepEqual((await handlers.changeLayout(window, "undo")).active.layout, initial.active.layout);
  assert.deepEqual((await handlers.changeLayout(window, "redo")).active.layout, applied.active.layout);
});

test("moves an existing library view and preserves a colliding user panel and the four-panel limit", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(join(dir, "layouts"));
  const librarySettings = { id: "library-settings", title: "Мои настройки", root: "view", nodes: [widget("view", "settings")] };
  const userPanel = { ...workPanel, id: "library-sessions" };
  const base = await store.propose("a", "Панели сверху", async (active) => ({
    ...active, signalArt,
    right: { ...active.right, mode: "stack" },
    top: { mode: "stack", size: "narrow", panels: ["custom:library-settings", "custom:library-sessions"] },
    customPanels: [librarySettings, userPanel],
  }));
  await store.apply("a", base.id);
  const window = { isDestroyed: () => true } as BrowserWindow;
  const handlers = createLayoutHandlers(dir, { identity: async () => "a", accessToken: async () => assert.fail() });
  const moved = await handlers.previewLayoutComponent(window, "settings");
  assert.equal(moved.panel, "custom:library-settings");
  assert.equal(moved.draft.layout.right.mode, "tabs");
  assert.deepEqual(moved.draft.layout.right.panels, [...defaultLayout.right.panels, moved.panel]);
  assert.deepEqual(moved.draft.layout.top?.panels, ["custom:library-sessions"]);
  assert.deepEqual(moved.draft.layout.customPanels, [librarySettings, userPanel]);
  assert.deepEqual(moved.draft.layout.signalArt, signalArt);
  await handlers.applyLayout(window, moved.draft.id);

  const sessions = await handlers.previewLayoutComponent(window, "sessions");
  assert.equal(sessions.panel, "custom:library-sessions-2");
  assert.deepEqual(sessions.draft.layout.customPanels.slice(0, 2), [librarySettings, userPanel]);
  assert.deepEqual(sessions.draft.layout.customPanels[2].nodes, [widget("view", "sessions")]);
  await handlers.applyLayout(window, sessions.draft.id);
  const fourth = await handlers.previewLayoutComponent(window, "workspace");
  const full = await handlers.applyLayout(window, fourth.draft.id);
  await assert.rejects(() => handlers.previewLayoutComponent(window, "sources"), /четырёх панелей/i);
  assert.deepEqual(await handlers.layout(), full);
  assert.equal((await handlers.previewLayoutComponent(window, "sessions")).panel, sessions.panel);
});

test("previews, applies, restores and persists a layout revision", async () => {
  const { dir, close } = await profile();
  try {
    const store = createLayoutStore(dir);
    const draft = await store.propose("a", "Shift panels", async (active) => ({
      ...active, theme: "phosphor", textSize: "large", inlineSignal: false,
      signalMotion: "still", signalGlyphs: "sparse", customPanels: [workPanel],
      left: { ...active.left, panels: [] },
      right: { ...active.right, panels: ["extensions"] },
      bottom: { mode: "tabs", size: "wide", panels: ["sources", "sessions", "attachments", "signal", "custom:workbench"] },
    }));
    assert.equal((await store.read("a")).active.rev, 0);
    const state = await store.apply("a", draft.id);
    assert.deepEqual(state.active.layout.bottom, { mode: "tabs", size: "wide", panels: ["sources", "sessions", "attachments", "signal", "custom:workbench"] });
    assert.deepEqual(state.active.layout.customPanels, [workPanel]);
    const undone = await store.change("a", "undo");
    assert.equal(undone.active.layout.theme, defaultLayout.theme);
    assert.ok(undone.active.rev > state.active.rev);
    assert.equal((await store.change("a", "redo")).active.layout.theme, "phosphor");
    assert.deepEqual((await createLayoutStore(dir).read("a")).active.layout, draft.layout);
    assert.deepEqual((await store.read("b")).active.layout, defaultLayout);
  } finally { await close(); }
});

test("previews a top dock and keeps saved v3 layouts without that dock or custom art intact", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const filename = join(dir, createHash("sha256").update("a").digest("hex") + ".json");
  const original = JSON.stringify({ rev: 9, cursor: 0, versions: [{ label: "Первый", layout: defaultLayout }] });
  await writeFile(filename, original);

  const store = createLayoutStore(dir);
  const before = await store.read("a");
  assert.deepEqual(before.active, { rev: 9, label: "Первый", layout: defaultLayout });
  assert.equal(Object.hasOwn(before.active.layout, "signalArt"), false);
  assert.equal(await readFile(filename, "utf8"), original);

  const top = { mode: "stack", size: "wide", panels: ["signal", "custom:workbench"] } as const;
  const draft = await store.propose("a", "Карта сверху", async (active) => ({
    ...active, inlineSignal: false, top, customPanels: [workPanel],
  }));
  assert.deepEqual(draft.layout.top, top);
  assert.deepEqual(await store.read("a"), before);
  assert.equal((await store.apply("a", draft.id)).active.rev, 10);

  const reopened = createLayoutStore(dir);
  assert.deepEqual((await reopened.read("a")).active.layout, draft.layout);
  assert.deepEqual((await reopened.change("a", "undo")).active.layout, before.active.layout);
  assert.deepEqual((await reopened.change("a", "redo")).active.layout.top, top);
});

test("keeps a version saved before navigation without rewriting its settings or history", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const file = join(dir, createHash("sha256").update("a").digest("hex") + ".json");
  const layout = { ...defaultLayout };
  Reflect.deleteProperty(layout, "navigation");
  const original = JSON.stringify({ rev: 7, cursor: 0, versions: [{ label: "Мой вид", layout }] });
  await writeFile(file, original);

  const state = await createLayoutStore(dir).read("a");
  assert.deepEqual(state.active, { rev: 7, label: "Мой вид", layout });
  assert.equal(await readFile(file, "utf8"), original);
});

test("opens former stock Paper versions without a right dock and keeps deliberately added right panels", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const file = join(dir, createHash("sha256").update("a").digest("hex") + ".json");
  const earlier = {
    ...defaultLayout, navigation: undefined,
    right: { ...defaultLayout.right, panels: ["sessions", "settings", "trace", "sources"] },
  };
  const previous = {
    ...defaultLayout, right: { ...defaultLayout.right, panels: ["trace", "sources"] },
  };
  const custom = {
    ...previous, right: { ...previous.right, panels: ["trace", "custom:workbench"] }, customPanels: [workPanel],
  };
  const original = JSON.stringify({ rev: 19, cursor: 1, versions: [
    { label: "Исходный вид", layout: earlier },
    { label: "Исходный вид", layout: previous },
    { label: "Я добавил трассу", layout: previous },
    { label: "Моя боковая панель", layout: custom },
  ] });
  await writeFile(file, original);

  const store = createLayoutStore(dir);
  assert.deepEqual(await store.read("a"), {
    active: { rev: 19, label: "Исходный вид", layout: defaultLayout }, canUndo: true, canRedo: true,
  });
  assert.deepEqual((await store.read("a")).active.layout.right.panels, []);
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual((await store.change("a", "undo")).active.layout, defaultLayout);
  assert.deepEqual((await store.change("a", "redo")).active.layout, defaultLayout);
  assert.deepEqual((await store.change("a", "redo")).active.layout, previous);
  assert.deepEqual((await store.change("a", "redo")).active.layout, custom);
  assert.deepEqual((await createLayoutStore(dir).read("a")).active.layout, custom);
});

test("reads former defaults without rewriting history or removing intentional shortcuts and panels", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const file = join(dir, createHash("sha256").update("a").digest("hex") + ".json");
  const former = {
    ...defaultLayout,
    right: { ...defaultLayout.right, panels: ["sessions", "settings", "trace", "sources"] },
    navigation: [
      { title: "Трасса", mark: "~", target: "trace" },
      { title: "Источники", mark: "#", target: "sources" },
      { title: "Компоненты", mark: "*", target: "components" },
    ],
  };
  const customized = {
    ...former, signalArt, theme: "graphite",
    navigation: [former.navigation[1], former.navigation[0]],
    right: { ...former.right, panels: ["settings", "sources", "sessions", "custom:workbench"] },
    customPanels: [workPanel],
  };
  const original = JSON.stringify({ rev: 19, cursor: 0, versions: [
    { label: "Включил светлую тему", layout: former },
    { label: "Переставил ярлыки", layout: customized },
  ] });
  await writeFile(file, original);

  const store = createLayoutStore(dir);
  const initial = await store.read("a");
  assert.deepEqual(initial, {
    active: { rev: 19, label: "Включил светлую тему", layout: {
      ...defaultLayout, right: { ...defaultLayout.right, panels: ["trace", "sources"] },
    } },
    canUndo: false, canRedo: true,
  });
  assert.deepEqual(initial.active.layout.navigation?.map(({ target }) => target), ["workspace", "components"]);
  assert.deepEqual(initial.active.layout.right.panels, ["trace", "sources"]);
  assert.equal(await readFile(file, "utf8"), original);

  const next = await store.change("a", "redo");
  assert.deepEqual(next.active, { rev: 20, label: "Переставил ярлыки", layout: {
    ...customized, right: { ...customized.right, panels: ["sources", "custom:workbench"] },
  } });
  assert.equal(next.canUndo, true);
  assert.equal(next.canRedo, false);
  assert.deepEqual((await createLayoutStore(dir).read("a")).active, next.active);
});

test("removes global destinations from generated right docks while keeping requested widgets", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const views: LayoutCustomPanel = { id: "workbench", title: "Рабочий блок", root: "content", nodes: [
    widget("content", "column", ["history", "controls"]), widget("history", "sessions"), widget("controls", "settings"),
  ] };
  const draft = await store.propose("a", "Блок из компонентов", async (layout) => ({
    ...layout,
    right: { ...layout.right, panels: ["settings", "sources", "sessions", "custom:workbench"] },
    customPanels: [views],
  }));
  assert.deepEqual(draft.layout.right.panels, ["sources", "custom:workbench"]);
  assert.deepEqual(draft.layout.customPanels, [views]);
  assert.deepEqual((await store.apply("a", draft.id)).active.layout, draft.layout);
});

test("previews ordered navigation and keeps its custom panels through apply, restart and undo", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const original = await store.read("a");
  assert.deepEqual(original.active.layout.navigation?.map(({ target }) => target), ["workspace", "components"]);

  const navigation = [
    { title: "Проект", mark: "d", target: "custom:workbench" },
    { title: "Источники", mark: "#", target: "sources" },
    { title: "Трасса", mark: "~", target: "trace" },
  ];
  const draft = await store.propose("a", "Навигация проекта", async (layout) => ({
    ...layout, navigation, customPanels: [workPanel],
  }));
  assert.deepEqual(draft.layout.navigation, navigation);
  assert.deepEqual(draft.layout.right, original.active.layout.right);
  assert.deepEqual(await store.read("a"), original);
  await store.apply("a", draft.id);

  const reopened = createLayoutStore(dir);
  assert.deepEqual((await reopened.read("a")).active.layout, draft.layout);
  assert.deepEqual((await reopened.change("a", "undo")).active.layout, original.active.layout);
  assert.deepEqual((await reopened.change("a", "redo")).active.layout.navigation, navigation);

  const withDock = await reopened.propose("a", "Панель проекта справа", async (layout) => ({
    ...layout, right: { ...layout.right, panels: [...layout.right.panels, "custom:workbench"] },
  }));
  assert.deepEqual(withDock.layout.navigation, navigation);
});

test("accepts only distinct, registered navigation entries and keeps pinned actions outside the layout", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const before = await store.read("a");
  const trace = { title: "Трасса", mark: "~", target: "trace" };
  const sources = { title: "Источники", mark: "#", target: "sources" };
  const invalid = [
    [{ ...trace, target: "new-chat" }], [{ ...trace, target: "sessions" }], [{ ...trace, target: "settings" }],
    [{ ...trace, target: "custom:missing" }], [{ ...trace, href: "https://example.test" }],
    ...["Новый диалог", " ЧАТЫ ", "Настройки", "Развернуть панель", "Свернуть панель", "<b>Ссылка</b>", ""]
      .map(title => [{ ...trace, title }]),
    ...["+", ":", "=", "<", ">", "[", "]", "Я", " ", "##", "a\n"].map(mark => [{ ...trace, mark }]),
    [trace, { ...sources, mark: "~" }], [trace, { ...sources, title: " трасса " }],
    [{ ...trace, mark: "x" }, { ...sources, mark: "X" }],
    [trace, { ...sources, target: "trace" }],
  ];
  for (const navigation of invalid) {
    await assert.rejects(() => store.propose("a", "Недопустимый пункт", async (layout) => ({ ...layout, navigation })), /описан/i);
  }
  assert.deepEqual(await store.read("a"), before);

  const empty = await store.propose("a", "Только закреплённые", async (layout) => ({ ...layout, navigation: [] }));
  assert.deepEqual(empty.layout.navigation, []);

  const targets = ["trace", "sources", "workspace", "components", "attachments", "extensions", "signal", "custom:workbench", "custom:other"];
  const navigation = targets.map((target, i) => ({ title: `Пункт ${i}`, mark: String(i), target }));
  await assert.rejects(() => store.propose("a", "Девять пунктов", async (layout) => ({
    ...layout, navigation, customPanels: [workPanel, { ...workPanel, id: "other" }],
  })), /описан/i);
  const full = await store.propose("a", "Восемь пунктов", async (layout) => ({
    ...layout, navigation: navigation.slice(0, 8), customPanels: [workPanel],
  }));
  assert.equal(full.layout.navigation?.length, 8);
});

test("keeps exact custom ASCII spacing through preview, apply, restart and undo", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const image = await store.propose("a", "Новый ровер", async (active) => ({ ...active, signalArt }));
  assert.deepEqual(image.layout.signalArt, signalArt);
  assert.deepEqual((await store.read("a")).active.layout, defaultLayout);
  await store.apply("a", image.id);

  const style = await store.propose("a", "Тёмная тема", async (active) => ({ ...active, theme: "graphite" }));
  await store.apply("a", style.id);
  const reopened = createLayoutStore(dir);
  assert.deepEqual((await reopened.read("a")).active.layout.signalArt, signalArt);

  const reset = await reopened.propose("a", "Встроенная форма", async (active) => ({ ...active, signalArt: null }));
  assert.equal(Object.hasOwn(reset.layout, "signalArt"), false);
  await reopened.apply("a", reset.id);
  const restored = createLayoutStore(dir);
  assert.equal(Object.hasOwn((await restored.read("a")).active.layout, "signalArt"), false);
  assert.deepEqual((await restored.change("a", "undo")).active.layout.signalArt, signalArt);
  assert.deepEqual((await restored.change("a", "undo")).active.layout.signalArt, signalArt);
  assert.deepEqual((await restored.change("a", "undo")).active.layout, defaultLayout);
  assert.equal(Object.hasOwn((await restored.change("a", "reset")).active.layout, "signalArt"), false);
});

test("accepts only a visible, bounded printable ASCII drawing with a plain title", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const invalid = [
    { ...signalArt, lines: [] },
    { ...signalArt, lines: ["  ", "", "  "] },
    { ...signalArt, lines: Array(19).fill("*") },
    { ...signalArt, lines: ["*".repeat(65)] },
    { ...signalArt, lines: ["a\t*"] },
    { ...signalArt, lines: ["a\n"] },
    { ...signalArt, lines: ["a\r"] },
    { ...signalArt, lines: ["a\x7f"] },
    { ...signalArt, lines: ["a·"] },
    { ...signalArt, title: "   " },
    { ...signalArt, title: "x".repeat(49) },
    { ...signalArt, title: "Новый\u202eобъект" },
    { ...signalArt, title: "<label>Сигнал</label>" },
    { ...signalArt, path: "remote-assets" },
  ];
  for (const art of invalid) {
    await assert.rejects(() => store.propose("a", "Невалидный ASCII", async (active) => ({ ...active, signalArt: art })), /описан/i);
  }
  const limit = { title: "Я".repeat(48), lines: Array.from({ length: 18 }, (_, i) => i ? "" : "*".padStart(64)) };
  const draft = await store.propose("a", "Рисунок максимального размера", async (active) => ({ ...active, signalArt: limit }));
  assert.deepEqual(draft.layout.signalArt, limit);
});

test("rejects foreign, stale or unsafe drafts without changing the active layout", async () => {
  const { dir, close } = await profile();
  try {
    const store = createLayoutStore(dir);
    const draft = await store.propose("a", "Dark", async (active) => ({ ...active, theme: "phosphor" }));
    const first = await store.propose("a", "Other", async (active) => ({ ...active, density: "compact" }));
    await assert.rejects(() => store.apply("b", draft.id), /черновик/i);
    await store.apply("a", first.id);
    await assert.rejects(() => store.apply("a", draft.id), /устарел/i);
    await assert.rejects(() => store.propose("a", "bad", async (active) => ({ ...active, privilegedAction: "disableStop" })), /описан/i);
    const invalid = [
      { left: { mode: "stack", size: "narrow", panels: ["sessions", "sessions"] } },
      { left: { mode: "stack", size: "narrow", panels: ["sources"] },
        right: { ...defaultLayout.right, panels: ["sources"] } },
      { bottom: { mode: "stack", size: "regular", panels: ["composer"] } },
      { bottom: { mode: "grid", size: "regular", panels: [] } },
      { bottom: { mode: "stack", size: "fullscreen", panels: [] } },
      { bottom: { mode: "stack", size: "regular", panels: [], css: "display: none" } },
      { top: { mode: "tabs", size: "regular", panels: ["sources"] },
        right: { ...defaultLayout.right, panels: ["sources"] } },
      { top: { mode: "tabs", size: "regular", panels: ["composer"] } },
      { top: { mode: "stack", size: "fullscreen", panels: ["signal"] } },
      { top: { mode: "stack", size: "regular", panels: ["signal"], css: "display: none" } },
      { top: { mode: "stack", size: "regular", panels: ["custom:missing"] } },
      { inlineSignal: "false" },
      { textSize: "tiny" },
      { schemaVersion: 1 },
      { schemaVersion: 2 },
      { signalMotion: "unbounded" },
      { signalGlyphs: "custom-font" },
    ];
    for (const change of invalid) {
      await assert.rejects(() => store.propose("a", "unsafe", async (active) => ({ ...active, ...change })), /описан/i);
    }
    await assert.rejects(() => store.propose("a", "old shape", async () => ({
      theme: "phosphor", density: "comfortable", ascii: "signal", inspector: "left", panels: ["sessions"],
    })), /описан/i);
    assert.equal((await store.read("a")).active.layout.density, "compact");
  } finally { await close(); }
});

test("enforces placements, single-parent composition trees, widget limits and plain titles", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const panels = (...ids: string[]) => ids.map(id => ({ ...workPanel, id }));
  const nodes = (...items: LayoutWidget[]) => [{ ...workPanel, nodes: items }];
  const cases: Record<string, unknown>[] = [
    { customPanels: [] },
    { right: { ...defaultLayout.right, panels: [] } },
    { right: { ...defaultLayout.right, panels: ["custom:workbench", "custom:workbench"] } },
    { bottom: { ...defaultLayout.bottom, panels: ["custom:workbench"] } },
    { right: { ...defaultLayout.right, panels: ["custom:workbench", "custom:missing"] } },
    { right: { ...defaultLayout.right, panels: ["custom:WORKBENCH"] } },
    { customPanels: panels("workbench", "workbench") },
    { customPanels: panels("workbench", "unused") },
    { customPanels: panels("workbench", "two", "three", "four", "five"),
      right: { ...defaultLayout.right, panels: ["custom:workbench", "custom:two", "custom:three", "custom:four", "custom:five"] } },
    { customPanels: [{ ...workPanel, id: "a".repeat(33) }] },
    { customPanels: [{ ...workPanel, title: " " }] },
    { customPanels: [{ ...workPanel, title: "я".repeat(49) }] },
    { customPanels: [{ ...workPanel, title: "Скрытый\u202eзаголовок" }] },
    { customPanels: [{ ...workPanel, title: "Повреждённый \ud800" }] },
    { customPanels: [{ ...workPanel, title: "<div>Источники</div>" }] },
    { customPanels: [{ ...workPanel, root: "missing" }] },
    { customPanels: nodes(widget("content", "column", ["child"]), widget("child", "row", ["content"])) },
    { customPanels: nodes(widget("content", "column", ["left", "right"]), widget("left", "row", ["shared"]),
      widget("right", "row", ["shared"]), widget("shared", "trace")) },
    { customPanels: nodes(widget("content", "row", ["status", "status"]), widget("status", "status")) },
    { customPanels: nodes(widget("content", "signal"), widget("unused", "workspace")) },
    { customPanels: nodes(widget("content", "status"), widget("content", "trace")) },
    { customPanels: nodes(widget("content", "signal", ["nested"]), widget("nested", "status")) },
    { customPanels: nodes(widget("content", "column")) },
    { customPanels: nodes(widget("content", "workspace", [], "web")) },
    { customPanels: nodes(widget("content", "column", ["_bad"]), widget("_bad", "trace")) },
    { customPanels: [{ ...workPanel, nodes: [{ ...widget("content", "signal"), action: "sign-out" }] }] },
    { customPanels: nodes(...deepNodes(9)) },
    { customPanels: nodes(widget("content", "row", ["a", "b", "c", "d", "e"]),
      ...["a", "b", "c", "d", "e"].map(id => widget(id, "trace"))) },
    { customPanels: nodes(...fullNodes(4)) },
  ];
  for (const [index, invalid] of cases.entries()) {
    await assert.rejects(() => store.propose("a", `Invalid ${index}`, async (active) => ({
      ...active, customPanels: [workPanel], right: { ...active.right, panels: ["custom:workbench"] }, ...invalid,
    })), /описан/i);
  }
  assert.deepEqual((await store.read("a")).active.layout, defaultLayout);
  const maxDepth = await store.propose("a", "Depth eight", async (active) => ({
    ...active, customPanels: nodes(...deepNodes(8)), right: { ...active.right, panels: ["custom:workbench"] },
  }));
  assert.equal(maxDepth.layout.customPanels[0].nodes.length, 8);
});

test("places four complete panels in one dock and retains the validated draft despite local mutations", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const store = createLayoutStore(dir);
  const maxNodes = fullNodes(3);
  assert.equal(maxNodes.length, 24);
  const panelIds = ["one", "two", "three", "four"];
  const draft = await store.propose("a", "Four panels", async (active) => ({
    ...active, customPanels: panelIds.map(id => ({ ...workPanel, id, nodes: maxNodes })),
    left: { ...active.left, panels: [] }, bottom: { ...active.bottom, panels: [] },
    right: { ...active.right, panels: ["sessions", "settings", "trace", "sources", "extensions", "attachments", "signal",
      ...panelIds.map(id => `custom:${id}`)] },
  }));
  assert.equal(draft.layout.customPanels.flatMap(panel => panel.nodes).length, 96);
  draft.layout.customPanels[0].nodes[0].children.push("unknown");
  assert.equal((await store.apply("a", draft.id)).active.layout.customPanels[0].nodes[0].children.length, 4);
});

test("migrates each saved legacy revision and its cursor across restarts", async () => {
  const { dir, close } = await profile();
  try {
    const legacy = { theme: "phosphor", density: "compact", ascii: "terrain" };
    const owner = "legacy";
    const file = join(dir, createHash("sha256").update(owner).digest("hex") + ".json");
    await writeFile(file, JSON.stringify({ rev: 12, cursor: 1, versions: [
      { label: "Первый", layout: { ...legacy, inspector: "left", panels: ["trace", "sessions", "sources"] } },
      { label: "Второй", layout: { ...legacy, inspector: "bottom", panels: ["extensions", "sessions", "trace"] } },
      { label: "Третий", layout: { ...legacy, inspector: "right", panels: ["sources"] } },
    ] }));

    const store = createLayoutStore(dir);
    const active = await store.read(owner);
    assert.deepEqual([active.active.rev, active.active.label, active.canUndo, active.canRedo], [12, "Второй", true, true]);
    assert.deepEqual(active.active.layout, {
      ...defaultLayout, ...legacy, textSize: "normal", inlineSignal: true,
      left: { mode: "stack", size: "narrow", panels: ["sessions"] },
      right: { mode: "tabs", size: "regular", panels: [] },
      bottom: { mode: "tabs", size: "regular", panels: ["extensions", "trace"] },
    });

    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.rev, 12);
    assert.equal(saved.cursor, 1);
    assert.deepEqual(saved.versions.map(({ layout }: { layout: { schemaVersion: number } }) => layout.schemaVersion), [3, 3, 3]);

    const reopened = createLayoutStore(dir);
    const first = await reopened.change(owner, "undo");
    assert.equal(first.active.label, "Первый");
    assert.deepEqual(first.active.layout.left, { mode: "stack", size: "regular", panels: ["sessions", "trace", "sources"] });
    assert.equal((await reopened.change(owner, "redo")).active.label, "Второй");
    const third = await reopened.change(owner, "redo");
    assert.equal(third.active.label, "Третий");
    assert.deepEqual(third.active.layout.left.panels, []);
    assert.deepEqual(third.active.layout.right.panels, ["sources"]);
    assert.deepEqual((await reopened.change(owner, "reset")).active.layout, defaultLayout);
  } finally { await close(); }
});

test("migrates v2 layouts without losing settings, labels or redo branches", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const v2 = {
    schemaVersion: 2, theme: "paper", density: "spacious", ascii: "terrain", textSize: "large", inlineSignal: false,
    left: { mode: "tabs", size: "wide", panels: ["attachments", "sessions"] },
    right: { mode: "stack", size: "narrow", panels: ["signal", "extensions"] },
    bottom: { mode: "tabs", size: "regular", panels: ["trace", "sources"] },
  };
  const filename = join(dir, createHash("sha256").update("v2").digest("hex") + ".json");
  await writeFile(filename, JSON.stringify({ rev: 9, cursor: 0, versions: [
    { label: "Первый", layout: v2 }, { label: "Второй", layout: { ...v2, theme: "phosphor" } },
  ] }));
  const store = createLayoutStore(dir);
  const current = await store.read("v2");
  assert.deepEqual(current, { active: { rev: 9, label: "Первый", layout: { ...defaultLayout, ...v2, schemaVersion: 3 } }, canUndo: false, canRedo: true });
  const raw = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(raw.versions[0].layout.schemaVersion, 3);
  assert.equal(raw.versions[1].layout.schemaVersion, 3);
  const reopened = createLayoutStore(dir);
  assert.equal((await reopened.change("v2", "redo")).active.layout.theme, "phosphor");
  assert.deepEqual((await reopened.change("v2", "undo")).active.layout, current.active.layout);
});

test("uses a safe default when stored layout is malformed", async () => {
  const { dir, close } = await profile();
  try {
    const store = createLayoutStore(dir);
    const draft = await store.propose("a", "Theme", async (active) => ({ ...active, theme: "paper" }));
    await store.apply("a", draft.id);
    const [file] = await readdir(dir);
    await writeFile(join(dir, file), "{bad");
    assert.deepEqual((await createLayoutStore(dir).read("a")).active.layout, defaultLayout);
  } finally { await close(); }
});

test("requests the strict v3 format and previews the final model output", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  const currentLayout = { ...defaultLayout };
  Reflect.deleteProperty(currentLayout, "navigation");
  const directory = join(dir, "layouts");
  await mkdir(directory);
  await writeFile(join(directory, createHash("sha256").update("a").digest("hex") + ".json"),
    JSON.stringify({ rev: 0, cursor: 0, versions: [{ label: "Старый вид", layout: currentLayout }] }));
  const views: LayoutCustomPanel = { id: "workbench", title: "Чаты и настройки", root: "content", nodes: [
    widget("content", "row", ["history", "controls"]), widget("history", "sessions"), widget("controls", "settings"),
  ] };
  const next = { ...defaultLayout, inlineSignal: false, signalMotion: "responsive", signalGlyphs: "terminal", customPanels: [views], signalArt,
    navigation: [{ title: "Обзор", mark: "o", target: "custom:workbench" }, ...defaultNavigation],
    top: { mode: "tabs", size: "wide", panels: ["attachments", "signal", "custom:workbench"] } };
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
    const request = JSON.parse(String(init?.body));
    assert.equal(request.store, false);
    assert.equal(request.stream, true);
    assert.deepEqual(JSON.parse(request.input[0].content), {
      request: "Перенеси файлы и сигнал вверх", currentLayout: defaultLayout,
    });
    const format = request.text.format;
    assert.equal(format.type, "json_schema");
    assert.equal(format.strict, true);
    assert.equal(format.schema.additionalProperties, false);
    assert.deepEqual(format.schema.properties.schemaVersion.enum, [3]);
    for (const field of ["customPanels", "navigation", "signalMotion", "signalGlyphs", "signalArt", "top"]) assert.ok(format.schema.required.includes(field));
    const navigation = format.schema.properties.navigation;
    assert.equal(navigation.maxItems, 8);
    assert.equal(navigation.items.additionalProperties, false);
    assert.deepEqual(navigation.items.required, ["title", "mark", "target"]);
    assert.deepEqual(navigation.items.properties.target.anyOf[0].enum,
      ["trace", "sources", "components", "workspace", "attachments", "extensions", "signal"]);
    const art = format.schema.properties.signalArt.anyOf.find((option: { type: string }) => option.type === "object");
    assert.ok(format.schema.properties.signalArt.anyOf.some((option: { type: string }) => option.type === "null"));
    assert.equal(art.additionalProperties, false);
    assert.deepEqual(art.required, ["title", "lines"]);
    assert.equal(art.properties.lines.minItems, 1);
    assert.equal(art.properties.lines.maxItems, 18);
    assert.equal(art.properties.lines.items.maxLength, 64);
    assert.ok(new RegExp(art.properties.lines.items.pattern, "u").test(signalArt.lines[2]));
    assert.ok(!new RegExp(art.properties.lines.items.pattern, "u").test("a\n"));
    const custom = format.schema.properties.customPanels.items;
    assert.equal(custom.additionalProperties, false);
    assert.deepEqual(custom.required, ["id", "title", "root", "nodes"]);
    assert.equal(custom.properties.nodes.items.additionalProperties, false);
    assert.deepEqual(custom.properties.nodes.items.required, ["id", "kind", "children", "sourceFilter"]);
    assert.ok(custom.properties.nodes.items.properties.kind.enum.includes("sessions"));
    assert.ok(custom.properties.nodes.items.properties.kind.enum.includes("settings"));
    for (const side of ["left", "right", "top", "bottom"]) {
      assert.equal(format.schema.properties[side].additionalProperties, false);
      assert.deepEqual(format.schema.properties[side].required, ["mode", "size", "panels"]);
      assert.ok(format.schema.properties[side].properties.panels.items.anyOf[0].enum.includes("settings"));
    }
    assert.match(request.instructions, /schemaVersion 3/);
    assert.match(request.instructions, /top dock.*above the transcript/);
    assert.match(request.instructions, /Paper layout has no right dock/);
    assert.match(request.instructions, /Chats toggles the history beside the conversation. Settings opens a dedicated screen/);
    assert.match(request.instructions, /printable ASCII/);
    assert.match(request.instructions, /leading and trailing spaces/);
    assert.match(request.instructions, /signalArt to null/);
    assert.match(request.instructions, /pinned actions.*outside the navigation array/i);
    const message = (phase: string, text: string) => ({ type: "message", phase, content: [{ type: "output_text", text }] });
    const event = { type: "response.completed", response: { output: [
      message("commentary", "Переставляю панели."), message("final_answer", JSON.stringify(next)),
    ] } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const owner = {} as BrowserWindow;
  const handlers = createLayoutHandlers(dir, { identity: async () => "a", accessToken: async () => "fixture-token" });
  const draft = await handlers.proposeLayout(owner, "Перенеси файлы и сигнал вверх", "fixture-model");
  assert.deepEqual(draft.layout, next);
  assert.deepEqual((await handlers.layout()).active.layout, currentLayout);
});

test("does not submit a request if the account switches while obtaining credentials", async (t) => {
  const { dir, close } = await profile();
  t.after(close);
  let account = "a";
  const handlers = createLayoutHandlers(dir, {
    identity: async () => account,
    async accessToken() {
      account = "b";
      return "new-account-token";
    },
  }, async () => assert.fail("A layout from the previous account must not be sent"));
  await assert.rejects(() => handlers.proposeLayout({} as BrowserWindow, "Use compact mode", "fixture-model"), /Аккаунт изменился/);
});
