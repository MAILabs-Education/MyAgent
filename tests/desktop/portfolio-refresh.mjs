import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { build } from "esbuild";

const executablePath = resolve(process.env.ORBIT_DESKTOP_EXECUTABLE ??
  "release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit");
const profile = await mkdtemp(join(tmpdir(), "orbit-portfolio-desktop-"));
const database = join(profile, "orbit.sqlite");
const sourceFile = join(profile, "snapshot.json");
const auditFile = join(profile, "calls.ndjson");
const clientId = "fixture-portfolio-client";
const subject = "fixture-portfolio-subject";
const ownerId = createHash("sha256").update(clientId + "\0" + subject).digest("base64url");
const account = { id: ownerId, clientId, subject, profile: {},
  tokens: { scope: "", accessToken: "fixture-local-account", expiresAt: Date.now() + 3_600_000 } };
const tabId = randomUUID();
const title = "Тестовый портфель";
const sourceId = "portfolio-test";
const toolName = "get_portfolio";
const exact = name => ({ name, exact: true });

async function snapshot(period) {
  const csv = await readFile(new URL(`../fixtures/portfolio-${period}.csv`, import.meta.url), "utf8");
  const rows = csv.trim().split(/\r?\n/u).slice(1).map(row => row.split(","));
  return { date: rows[0][0], positions: rows.map(([, issuer, security, value]) => ({ issuer, security, valueRub: Number(value) })) };
}

function launch() {
  return electron.launch({
    executablePath, args: [`--user-data-dir=${profile}`, "--use-mock-keychain", "--disable-background-networking"],
  });
}

async function observe(app) {
  await app.evaluate(({ Notification }) => {
    globalThis.portfolioNotifications = [];
    globalThis.displayedPortfolioNotifications = 0;
    const show = Notification.prototype.show;
    Notification.prototype.show = function () {
      globalThis.portfolioNotifications.push({ title: this.title, body: this.body });
      this.once("show", () => { globalThis.displayedPortfolioNotifications++; });
      return show.call(this);
    };
  });
  const page = await app.firstWindow();
  await page.waitForURL("orbit://app/desktop.html");
  await page.evaluate(() => {
    window.portfolioChecks = [];
    window.orbitDesktop.onPortfolioRefresh(event => window.portfolioChecks.push(event));
  });
  return page;
}

async function visibleGuest(app) {
  return app.evaluate(async ({ webContents }) => {
    const guest = webContents.getAllWebContents().find(view => /^orbit-widget:\/\/[^/]+\/$/u.test(view.getURL()));
    return guest?.executeJavaScript(`({ text: document.body.innerText, day: document.querySelector("output")?.dataset.date })`);
  });
}

async function showPortfolio(page) {
  const rail = page.getByRole("navigation", exact("Левая навигация"));
  await rail.getByRole("button", exact(title)).click();
  await expect(page.getByRole("region", exact(title)).getByTestId("canvas-guest-host")).toBeInViewport();
}

let app;
try {
  const [before, after] = await Promise.all([snapshot("before"), snapshot("after")]);
  const aboveAgain = { ...after, date: "2026-12-05" };
  await writeFile(sourceFile, JSON.stringify(before));
  app = await launch();
  await expect((await app.firstWindow()).getByTestId("harness-shell")).toBeVisible();
  await app.evaluate(async ({ app, safeStorage }, { profile, account }) => {
    const { realpath, writeFile } = process.getBuiltinModule("node:fs/promises");
    const { join } = process.getBuiltinModule("node:path");
    if (await realpath(app.getPath("userData")) !== await realpath(profile)) throw Error("Wrong Orbit test profile.");
    const sealed = await safeStorage.encryptStringAsync(JSON.stringify({ activeId: account.id, registrations: [account] }));
    await writeFile(join(profile, "auth", "accounts.encrypted"), sealed, { mode: 0o600, flag: "wx" });
  }, { profile, account });
  await app.close();
  app = undefined;

  const storeEntry = join(profile, "canvas-store.mjs");
  await build({ entryPoints: ["src/desktop/canvas/store.ts"], outfile: storeEntry, bundle: true, platform: "node", format: "esm" });
  const { createCanvasStore } = await import(pathToFileURL(storeEntry).href);
  const db = new DatabaseSync(database);
  try {
    createCanvasStore(db).read(ownerId, { theme: { preset: "paper" }, background: null, tabs: [{
      id: tabId, title, stateVersion: 1, dataKind: "portfolio", stateDescription: "Portfolio with limitPct, before and after.",
      html: "<h1>Портфель</h1><output></output>", css: "",
      js: `window.orbitCanvas.getState().then(({value}) => {
        const output = document.querySelector("output");
        if (!value) { output.textContent = "Нет снимков"; return; }
        const weight = snapshot => 100 * snapshot.positions.filter(row => row.issuer === "ALPHA")
          .reduce((sum, row) => sum + row.valueRub, 0) / snapshot.positions.reduce((sum, row) => sum + row.valueRub, 0);
        output.dataset.date = value.after.date;
        output.textContent = "ALPHA " + weight(value.before) + "% → " + weight(value.after) + "% · лимит " + value.limitPct + "%";
      });`,
    }] });
  } finally { db.close(); }

  app = await launch();
  let page = await observe(app);
  const session = await page.evaluate(() => window.orbitDesktop.session());
  assert.equal(session.authenticated, true);
  assert.equal(session.planEnabled, false);

  const state = await page.evaluate(({ id, path, sourceFile, auditFile, node, toolName }) => {
    const bridge = window.orbitDesktop;
    return bridge.saveMcp({ id, name: "Тестовый MCP", enabled: true,
      transport: { type: "stdio", command: node, args: [path, sourceFile, auditFile] } })
      .then(() => bridge.setMcpTool(id, toolName, true));
  }, { id: sourceId, path: fileURLToPath(new URL("../fixtures/portfolio-mcp.mjs", import.meta.url)),
    sourceFile, auditFile, node: process.execPath, toolName });
  assert.deepEqual(state.servers[0].tools.map(({ name, enabled, readOnly }) => ({ name, enabled, readOnly })),
    [{ name: toolName, enabled: true, readOnly: true }]);
  // Reload the renderer so its settings read the extension registry saved through the normal IPC.
  await page.reload();
  await page.evaluate(() => {
    window.portfolioChecks = [];
    window.orbitDesktop.onPortfolioRefresh(event => window.portfolioChecks.push(event));
  });
  await page.getByRole("button", exact("Настройки")).click();
  await page.getByRole("tab", exact("Автообновление")).click();
  await page.getByRole("combobox", exact("Холст портфеля")).selectOption(tabId);
  await page.getByRole("combobox", exact("Источник MCP")).selectOption(JSON.stringify([sourceId, toolName]));
  await page.getByRole("spinbutton", exact("Интервал, секунд")).fill("5");
  await page.getByRole("spinbutton", exact("Лимит, %")).fill("25");
  await expect(page.getByRole("checkbox", exact("Обновлять автоматически"))).toBeChecked();
  await page.getByRole("button", exact("Сохранить правило")).click();
  await expect.poll(() => page.evaluate(() => window.orbitDesktop.portfolioRefreshList())).toMatchObject([
    { enabled: true, tabId, serverId: sourceId, intervalSeconds: 5, limitPct: 25 },
  ]);
  await showPortfolio(page);
  await expect.poll(async () => (await visibleGuest(app))?.text, { timeout: 12_000 }).toContain("22% → 22%");

  await writeFile(sourceFile, JSON.stringify(after));
  await expect.poll(async () => (await visibleGuest(app))?.text, { timeout: 12_000 }).toContain("22% → 28%");
  await writeFile(sourceFile, JSON.stringify(aboveAgain));
  await expect.poll(async () => (await visibleGuest(app))?.text, { timeout: 12_000 }).toContain("28% → 28%");

  const notifications = await app.evaluate(() => globalThis.portfolioNotifications);
  assert.deepEqual(notifications, [{ title: `Лимит портфеля · ${title}`, body: "ALPHA · 22% → 28%, лимит 25%" }]);
  const operatingSystemShowEvents = await app.evaluate(() => globalThis.displayedPortfolioNotifications);
  const updates = await page.evaluate(() => window.portfolioChecks);
  assert.equal(updates.filter(event => event.updated).length, 3);
  assert.deepEqual(updates.flatMap(event => event.alerts), [{ issuer: "ALPHA", beforePct: 22, afterPct: 28, limitPct: 25 }]);
  assert.deepEqual(await page.evaluate(() => window.orbitDesktop.listChats()), []);

  const recovered = { ...aboveAgain, date: "2026-12-06" };
  await writeFile(sourceFile, JSON.stringify(recovered));
  await app.evaluate(({ app }) => {
    const agent = app.getAppMetrics().find(metric => metric.type === "Utility" &&
      [metric.name, metric.serviceName].includes("Orbit Agent"));
    if (!agent) throw Error("Orbit's utility process was not found.");
    process.kill(agent.pid, "SIGKILL");
  });
  await expect.poll(async () => (await visibleGuest(app))?.day, { timeout: 12_000 }).toBe(recovered.date);
  assert.deepEqual(await app.evaluate(() => globalThis.portfolioNotifications), notifications);

  await app.close();
  app = undefined;
  const audit = async () => (await readFile(auditFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const whileOpen = await audit();
  assert.deepEqual(whileOpen, [before, after, aboveAgain, recovered].map(({ date }) => ({ date, tool: toolName })));
  const resumed = { ...aboveAgain, date: "2026-12-07" };
  await writeFile(sourceFile, JSON.stringify(resumed));
  await wait(5_300);
  assert.deepEqual(await audit(), whileOpen);

  app = await launch();
  page = await observe(app);
  await showPortfolio(page);
  await expect.poll(async () => (await visibleGuest(app))?.day, { timeout: 12_000 }).toBe(resumed.date);
  assert.deepEqual(await audit(), [...whileOpen, { date: resumed.date, tool: toolName }]);
  assert.deepEqual(await app.evaluate(() => globalThis.portfolioNotifications), []);
  console.log(JSON.stringify({ kind: "desktop-portfolio-refresh", sameFixture: true, intervalSeconds: 5,
    alphaPct: [22, 28, 28], limitPct: 25, notificationsRequested: notifications.length, operatingSystemShowEvents,
    autoRefreshedOpenCanvas: true, recoveredWorker: true, stoppedOnQuit: true, resumedAfterRelaunch: true, chatsCreated: 0 }));
} finally {
  try { await app?.close(); }
  finally { await rm(profile, { recursive: true, force: true }); }
}
