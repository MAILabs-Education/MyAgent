import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCanvasStore } from "../src/desktop/canvas/store.js";
import { createPortfolioRefresh } from "../src/desktop/worker/portfolio-refresh.js";
import { defaultCanvas, type PortfolioRefreshConfig, type PortfolioRefreshEvent } from "../src/shared/canvas.js";

const ownerId = "fixture-owner";
const tabId = randomUUID();
const tab = {
  id: tabId, title: "Тестовый портфель", html: "<h1>Портфель</h1>", css: "", js: "",
  stateVersion: 1, dataKind: "portfolio" as const,
};
const config: PortfolioRefreshConfig = {
  tabId, serverId: "fixture-server", toolName: "get_portfolio", limitPct: 25, intervalSeconds: 5, enabled: true,
};
const snapshot = {
  date: "2026-12-05", positions: [
    { issuer: "ALPHA", security: "ALPHA-A", valueRub: 28 },
    { issuer: "BETA", security: "BETA-B", valueRub: 72 },
  ],
};

async function setup(t: TestContext, options: Parameters<typeof createPortfolioRefresh>[1]) {
  const directory = await mkdtemp(join(tmpdir(), "orbit-portfolio-refresh-"));
  const filename = join(directory, "orbit.sqlite");
  const db = new DatabaseSync(filename);
  const canvas = createCanvasStore(db);
  canvas.read(ownerId, { ...defaultCanvas, tabs: [tab] });
  const service = createPortfolioRefresh(filename, options);
  t.after(async () => {
    try { await service.close(); }
    finally { db.close(); await rm(directory, { recursive: true, force: true }); }
  });
  return { canvas, service };
}

test("validates the interval and limit and only binds an applied portfolio canvas", async t => {
  const { service } = await setup(t, {
    async fetchSnapshot() { throw new Error("Unexpected background request"); },
    publish() {},
  });
  assert.throws(() => service.save(ownerId, { ...config, intervalSeconds: 4 }), /интервал/iu);
  assert.throws(() => service.save(ownerId, { ...config, limitPct: 0 }), /лимит/iu);
  assert.throws(() => service.save(ownerId, { ...config, limitPct: 101 }), /лимит/iu);
  assert.throws(() => service.save(ownerId, { ...config, tabId: randomUUID() }), /холст|вкладка/iu);
  assert.throws(() => service.save("different-owner", config), /холст|вкладка/iu);
  assert.deepEqual(service.list(ownerId), []);
});

test("replacing a polling rule waits for the previous fetch and discards its late result", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const published = Promise.withResolvers<PortfolioRefreshEvent>();
  let fetchCount = 0;
  const { service, canvas } = await setup(t, {
    async fetchSnapshot() {
      if (++fetchCount === 1) {
        started.resolve();
        await release.promise;
        return { ...snapshot, date: "2026-12-04" };
      }
      return snapshot;
    },
    publish(_owner, event) { published.resolve(event); },
  });
  try {
    service.activate(ownerId);
    service.save(ownerId, config);
    await started.promise;
    service.save(ownerId, { ...config, limitPct: 30 });
    await wait(25);
    assert.equal(fetchCount, 1);
    release.resolve();
    const result = await published.promise;
    assert.equal(result.rule.limitPct, 30);
    assert.equal(result.updated, true);
    assert.deepEqual(result.alerts, []);
    assert.equal(fetchCount, 2);
    assert.deepEqual(canvas.getTabState(ownerId, tabId, 1), { value: { limitPct: 30, before: snapshot, after: snapshot }, version: 1 });
  } finally { release.resolve(); }
});

test("a user change while MCP is fetching remains intact", { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const published = Promise.withResolvers<PortfolioRefreshEvent>();
  const { service, canvas } = await setup(t, {
    async fetchSnapshot() {
      started.resolve();
      await release.promise;
      return snapshot;
    },
    publish(_owner, event) { published.resolve(event); },
  });
  const manual = { note: "Пользователь изменил данные" };
  try {
    service.activate(ownerId);
    service.save(ownerId, config);
    await started.promise;
    canvas.setTabState(ownerId, tabId, 1, 0, manual);
    release.resolve();
    const result = await published.promise;
    assert.equal(result.updated, false);
    assert.match(result.rule.error ?? "", /изменились/iu);
    assert.deepEqual(result.alerts, []);
    assert.deepEqual(canvas.getTabState(ownerId, tabId, 1), { value: manual, version: 1 });
  } finally { release.resolve(); }
});

test("the refresh keeps the last snapshot when MCP returns older data", { timeout: 5000 }, async t => {
  let published = Promise.withResolvers<PortfolioRefreshEvent>();
  let current = snapshot;
  const { service, canvas } = await setup(t, {
    async fetchSnapshot() { return current; },
    publish(_owner, event) { published.resolve(event); },
  });
  service.activate(ownerId);
  service.save(ownerId, config);
  assert.equal((await published.promise).updated, true);

  current = { ...snapshot, date: "2026-12-04T19:00:00+03:00" };
  published = Promise.withResolvers<PortfolioRefreshEvent>();
  service.save(ownerId, config);
  const result = await published.promise;
  assert.equal(result.updated, false);
  assert.match(result.rule.error ?? "", /более ранний снимок/iu);
  assert.deepEqual(result.alerts, []);
  assert.deepEqual(canvas.getTabState(ownerId, tabId, 1),
    { value: { limitPct: 25, before: snapshot, after: snapshot }, version: 1 });
});
