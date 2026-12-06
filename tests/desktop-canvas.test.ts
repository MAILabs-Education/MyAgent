import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canvasDesignFromLayout, createCanvasStore } from "../src/desktop/canvas/store.js";
import { createChatStore } from "../src/server/store.js";
import { defaultLayout } from "../src/shared/desktop.js";

const calendar = { type: "createTab", title: "Календарь", html: "<div></div>", css: "", js: "", stateVersion: 1 };

test("canvas protects the shell and rejects invalid code before publishing a draft", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  assert.throws(() => store.prepare("one", 0, [calendar, { type: "hideComposer" }], "Черновик"), /Недопустим/);
  assert.throws(() => store.prepare("one", 0, [{ ...calendar, nodeIntegration: true }], "Черновик"), /Недопустим/);
  assert.throws(() => store.prepare("one", 0, [{ ...calendar, js: "function broken{" }], "Черновик"), /JavaScript/);
  assert.throws(() => store.prepare("one", 0, [{ type: "setBackground", background: { assetId: "/tmp/image.png" } }], "Черновик"), /Недопустим/);
  assert.throws(() => store.prepare("one", 0, [{ type: "setTheme", theme: { preset: "paper", colors: {
    surface: "#ffffff", ink: "#ffffff", muted: "#444444", accent: "#444444", onAccent: "#ffffff",
  } } }], "Черновик"), /контраст/);
  assert.deepEqual(store.read("one").design.tabs, []);
});

test("canvas commits only completed authored drafts and applies once at the original revision", () => {
  using db = new DatabaseSync(":memory:");
  const chats = createChatStore(db, { persistentEvents: true });
  const store = createCanvasStore(db);
  const chat = chats.create("one");
  const first = chats.start(chat, "one", randomUUID(), "Добавь вкладку");
  const draft = store.prepare("one", 0, [calendar], "Добавить вкладку");
  const competing = store.prepare("one", 0, [{ type: "setTheme", theme: { preset: "graphite" } }], "Выбрать тему");

  assert.throws(() => store.commitDraft("one", chat.id, first.id, draft), /заверш/);
  chats.finish(first, { id: first.id, role: "assistant", text: "Откройте предпросмотр.", sources: [], tools: [], status: "completed" }, first.event_id + 1,
    undefined, () => store.commitDraft("one", chat.id, first.id, draft));
  assert.deepEqual(store.draftRefs("one", chat.id)[first.id], { id: draft.id, summary: draft.summary });
  store.commitLocalDraft("one", competing);
  assert.deepEqual(store.preview("one", draft.id), draft);
  assert.throws(() => store.preview("two", draft.id), /Черновик недоступен/);
  assert.deepEqual(store.read("one").design.tabs, []);

  const applied = store.apply("one", draft.id);
  assert.equal(applied.rev, 1);
  assert.deepEqual(store.apply("one", draft.id), applied);
  assert.deepEqual(store.draftRefs("one", chat.id), {});
  assert.throws(() => store.apply("one", competing.id), /устарел/);
  assert.deepEqual(store.change("one", "undo").design.tabs, []);
  assert.deepEqual(store.change("one", "redo").design, applied.design);
  assert.deepEqual(createCanvasStore(db).read("one").design, applied.design);
});

test("canvas prepares a portfolio refresh from known sources and commits it with the design", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE activated (tab_id TEXT PRIMARY KEY)");
  const store = createCanvasStore(db);
  const source = { serverId: "fixture", serverName: "Тестовый портфель", toolName: "get_portfolio" };
  const refresh = { serverId: source.serverId, toolName: source.toolName, intervalSeconds: 5, limitPct: 25 };
  const portfolio = { ...calendar, title: "Портфель", dataKind: "portfolio", refresh };

  assert.throws(() => store.prepare("one", 0, [portfolio], "Черновик"), /источник/u);
  assert.throws(() => store.prepare("one", 0, [{ ...calendar, refresh }], "Черновик", [source]), /портфел/u);
  assert.throws(() => store.prepare("one", 0, [{ ...portfolio, refresh: { ...refresh, intervalSeconds: 4 } }], "Черновик", [source]), /Недопустим/u);
  assert.throws(() => store.prepare("one", 0, [{ ...portfolio, refresh: { ...refresh, limitPct: 101 } }], "Черновик", [source]), /Недопустим/u);

  const draft = store.prepare("one", 0, [portfolio], "Черновик", [source]);
  store.commitLocalDraft("one", draft);
  const reopened = createCanvasStore(db);
  const tabId = draft.design.tabs[0].id;
  const rule = { ...refresh, tabId, serverName: source.serverName };
  assert.deepEqual(reopened.preview("one", draft.id).portfolioRefresh, [rule]);
  assert.deepEqual(reopened.pendingPortfolioRefresh("one", draft.id), [rule]);
  assert.equal(Object.hasOwn(draft.design.tabs[0], "refresh"), false);
  assert.throws(() => reopened.apply("one", draft.id), /автообновлен/u);
  assert.throws(() => reopened.apply("one", draft.id, (connection, rules) => {
    assert.deepEqual(rules, [rule]);
    assert.equal(reopened.read("one").design.tabs[0].id, tabId);
    connection.prepare("INSERT INTO activated VALUES (?)").run(tabId);
    throw new Error("fixture rollback");
  }), /fixture rollback/u);
  assert.deepEqual(reopened.read("one").design.tabs, []);
  assert.deepEqual(db.prepare("SELECT * FROM activated").all(), []);
  const applied = reopened.apply("one", draft.id, (connection, [candidate]) => {
    connection.prepare("INSERT INTO activated VALUES (?)").run(candidate.tabId);
  });
  assert.equal(applied.design.tabs[0].id, tabId);
  assert.deepEqual(reopened.pendingPortfolioRefresh("one", draft.id), []);
  assert.deepEqual(reopened.apply("one", draft.id, () => assert.fail("already applied")), applied);
});

test("canvas opens drafts saved before portfolio refresh metadata existed", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  const draft = store.prepare("one", 0, [calendar], "Добавить вкладку");
  store.commitLocalDraft("one", draft);
  db.exec("ALTER TABLE canvas_drafts DROP COLUMN portfolio_refresh");

  const reopened = createCanvasStore(db);
  assert.deepEqual(reopened.preview("one", draft.id), draft);
  assert.deepEqual(reopened.pendingPortfolioRefresh("one", draft.id), []);
  assert.deepEqual(reopened.apply("one", draft.id).design, draft.design);
});

test("canvas isolates and retains tab data through close, deletion and undo", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  const draft = store.prepare("one", 0, [calendar], "Добавить вкладку");
  store.commitLocalDraft("one", draft);
  const applied = store.apply("one", draft.id);
  const tab = applied.design.tabs[0];
  const value = [{ title: "Проверить сборку", date: "2027-01-04" }];
  assert.deepEqual(store.getTabState("one", tab.id, 1), { value: null, version: 0 });
  assert.deepEqual(store.setTabState("one", tab.id, 1, 0, value), { version: 1 });
  assert.throws(() => store.setTabState("one", tab.id, 1, 0, value), /измени/);
  assert.throws(() => store.setTabState("one", tab.id, 1, 1, { large: "а".repeat(65_536) }), /64 КиБ/);
  const recursive: { next?: unknown } = {};
  recursive.next = recursive;
  assert.throws(() => store.setTabState("one", tab.id, 1, 1, recursive), /JSON/);
  assert.throws(() => store.setTabState("one", tab.id, 1, 1, new Date()), /JSON/);
  assert.throws(() => store.setTabState("two", tab.id, 1, 0, value), /Вкладка недоступна/);
  assert.deepEqual(store.getTabState("two", tab.id, 1), { value: null, version: 0 });
  const removal = store.prepare("one", applied.rev, [{ type: "deleteTab", id: tab.id }], "Убрать вкладку");
  store.commitLocalDraft("one", removal);
  store.apply("one", removal.id);
  assert.throws(() => store.setTabState("one", tab.id, 1, 1, null), /Вкладка недоступна/);
  store.change("one", "undo");
  assert.deepEqual(createCanvasStore(db).getTabState("one", tab.id, 1), { value, version: 1 });
});

test("canvas expired drafts cannot be reopened or applied", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  const draft = store.prepare("one", 0, [calendar], "Добавить вкладку");
  store.commitLocalDraft("one", draft);
  db.prepare("UPDATE canvas_drafts SET created_at = 0 WHERE id = ?").run(draft.id);
  assert.throws(() => store.preview("one", draft.id), /Черновик недоступен/);
  assert.throws(() => store.apply("one", draft.id), /Черновик недоступен/);
  assert.equal(store.read("one").rev, 0);
});

test("canvas never reuses a replaced state version when editing after undo", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  const original = store.prepare("one", 0, [calendar], "Добавить вкладку");
  store.commitLocalDraft("one", original);
  const added = store.apply("one", original.id);
  const { id } = added.design.tabs[0];
  const replacement = { type: "replaceTabContent", id, html: "<article>Новая вкладка</article>", css: "", js: "", stateVersion: 2 };
  const update = store.prepare("one", added.rev, [replacement], "Заменить вкладку");
  store.commitLocalDraft("one", update);
  store.apply("one", update.id);
  store.setTabState("one", id, 2, 0, "private old branch");

  const undone = store.change("one", "undo");
  const reopened = createCanvasStore(db);
  assert.equal(reopened.tabStateVersionFloor("one", id), 3);
  assert.equal(reopened.tabStateVersionFloor("two", id), 1);
  assert.throws(() => reopened.prepare("one", undone.rev, [replacement], "Создать другую вкладку"), /stateVersion не ниже 3/);
  assert.equal(reopened.prepare("one", undone.rev, [{ ...replacement, stateVersion: 1 }], "Обновить разметку").design.tabs[0].stateVersion, 1);
  const fresh = reopened.prepare("one", undone.rev, [{ ...replacement, stateVersion: 3 }], "Создать другую вкладку");
  reopened.commitLocalDraft("one", fresh);
  assert.equal(reopened.apply("one", fresh.id).design.tabs[0].stateVersion, 3);
  assert.deepEqual(reopened.getTabState("one", id, 3), { value: null, version: 0 });
});

test("canvas imports the existing theme and right dock once", () => {
  using db = new DatabaseSync(":memory:");
  const store = createCanvasStore(db);
  const title = "🌕".repeat(36);
  const design = canvasDesignFromLayout({ ...defaultLayout, theme: "graphite",
    right: { ...defaultLayout.right, panels: ["trace", "sources", "attachments", "signal", "extensions", "custom:moon", "custom:second"] },
    left: { ...defaultLayout.left, panels: ["sessions"] },
    customPanels: [
      { id: "moon", title, root: "status", nodes: [{ id: "status", kind: "status", children: [], sourceFilter: "all" }] },
      { id: "second", title: "Проект", root: "status", nodes: [{ id: "status", kind: "status", children: [], sourceFilter: "all" }] },
    ],
  });
  assert.equal(store.read("one", design).design.theme.preset, "graphite");
  assert.deepEqual(design.tabs.map(tab => tab.legacyPanel), ["trace", "sources", "attachments", "signal", "extensions", "custom:moon", "custom:second"]);
  assert.equal(design.tabs[5].title, title);
  assert.throws(() => store.prepare("one", 0, [calendar], "Добавить новую вкладку"), /шести вкладок/);
  const reordered = store.prepare("one", 0, [{ type: "moveTab", id: design.tabs[0].id, index: 6 }], "Переместить вкладку");
  assert.equal(reordered.design.tabs.at(-1)?.legacyPanel, "trace");
  assert.deepEqual(store.read("one", canvasDesignFromLayout(defaultLayout)).design, design);
});
