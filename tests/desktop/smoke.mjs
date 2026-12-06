import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { build } from "esbuild";
import { verifyDocumentDrop } from "./document-drop.mjs";
import { verifyHistory } from "./history.mjs";
import { verifyMcpOAuth } from "./mcp-oauth.mjs";

const artifacts = process.env.ORBIT_DESKTOP_CAPTURE_DIR;
const executablePath = resolve(process.env.ORBIT_DESKTOP_EXECUTABLE ?? "release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit");
const desktopResources = resolve(dirname(executablePath), "../Resources/app/desktop");
const working = await mkdtemp(join(tmpdir(), "orbit-desktop-check-"));

function pdfFixture() {
  const pageText = "BT /F1 14 Tf 50 50 Td (Orbit PDF fixture) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${pageText.length} >>\nstream\n${pageText}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return pdf + `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

let app;
try {
  const text = join(working, "check.txt");
  const pdf = join(working, "check.pdf");
  const unreadable = join(working, "broken.pdf");
  await writeFile(text, "Орбита проверяет документ и сохраняет локатор.\n");
  await writeFile(pdf, pdfFixture(), "ascii");
  await writeFile(unreadable, "This is no PDF.\n");
  app = await electron.launch({
    executablePath,
    args: [`--user-data-dir=${join(working, "profile")}`],
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  const window = await app.firstWindow();
  assert.equal(window.url(), "orbit://app/desktop.html");
  assert.equal(await window.evaluate(() => typeof window.require), "undefined");
  const runtime = await window.evaluate(() => window.orbitDesktop.runtime());
  assert.equal(runtime.fts5, true);
  assert.match(runtime.electron, /^45\./);
  assert.match(runtime.node, /^24\./);
  assert.equal((await window.evaluate(() => window.orbitDesktop.session())).authenticated, false);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.models()), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.probeAgent("gpt-example")), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.previewSkillImport()), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.chooseProjectFolder("bad-id")), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.applyProjectEdit("bad-id", "draft-id")), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.connectMcpOAuth("fixture")), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.readSkillScript("fixture", "scripts/example.js", "0".repeat(64))), /ChatGPT/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.saveMcp({
    id: "fixture", name: "Fixture", enabled: false, transport: { type: "http", url: "https://example.test/mcp" },
  }, { type: "bearer", token: "fixture-only" })), /ChatGPT/);

  await app.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.shift()] });
  }, [text, pdf, unreadable]);
  const plain = await window.evaluate(() => window.orbitDesktop.probeDocument());
  assert.equal(plain.name, "check.txt");
  assert.match(plain.excerpt, /Орбита проверяет/);
  assert.match(plain.location, /строк/);
  const indexed = await window.evaluate(() => window.orbitDesktop.probeDocument());
  assert.equal(indexed.name, "check.pdf");
  assert.match(indexed.location, /стр\. 1/);
  assert.match(indexed.excerpt, /Orbit PDF fixture/);
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.probeDocument()), /PDF/);

  await expect(window.getByTestId("harness-shell")).toBeVisible();
  await expect(window.getByTestId("harness-signal")).toBeVisible();
  assert.equal(await window.evaluate(() => typeof window.orbitDesktop.proposeLayout), "undefined");
  await assert.rejects(() => window.evaluate(() => window.orbitDesktop.canvasApply(crypto.randomUUID())), /черновик/i);
  const layout = await window.evaluate(async () => {
    const previous = await window.orbitDesktop.canvasRead();
    const reset = await window.orbitDesktop.canvasChange("reset");
    return { previous, reset };
  });
  assert.deepEqual(layout.previous.design, { theme: { preset: "paper" }, background: null, tabs: [] });
  assert.deepEqual(layout.reset.design, layout.previous.design);
  assert.ok(layout.reset.rev > layout.previous.rev);
  const right = window.getByRole("complementary", { name: "Пользовательские вкладки" });
  await expect(right).toHaveCount(0);
  await expect(window.getByTestId("desktop-connection")).toHaveText("Подключить ChatGPT");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1024, 768));
  await expect.poll(() => window.evaluate(() => window.innerWidth)).toBe(1024);
  assert.ok(await window.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const rail = window.getByRole("navigation", { name: "Левая навигация", exact: true });
  const expand = rail.getByRole("button", { name: "Развернуть панель", exact: true });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expand.press("Enter");
  const collapse = rail.getByRole("button", { name: "Свернуть панель", exact: true });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(collapse).toBeFocused();
  await expect(rail.getByRole("button", { name: "Трасса", exact: true })).toHaveCount(0);
  await expect(rail.getByRole("button", { name: "Проект", exact: true })).toBeVisible();
  const chats = window.getByRole("complementary", { name: "История чатов", exact: true });
  const chatsButton = rail.getByRole("button", { name: "Чаты", exact: true });
  await expect(chats.getByRole("searchbox", { name: "Найти чат" })).toBeVisible();
  await chats.getByRole("button", { name: "Скрыть историю чатов", exact: true }).click();
  await expect(chats).toBeHidden();
  await expect(chatsButton).toBeFocused();
  await chatsButton.press("Enter");
  await expect(chats).toBeVisible();
  await expect(rail.getByRole("button", { name: "Новый диалог", exact: true })).toBeVisible();
  await collapse.click();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  if (artifacts) {
    await mkdir(artifacts, { recursive: true });
    await window.screenshot({ path: join(artifacts, "orbit-harness-ready.png") });
  }
  await app.evaluate(({ Menu }) => {
    const item = Menu.getApplicationMenu()?.items[0]?.submenu?.items.find(candidate => candidate.accelerator === "CommandOrControl+,");
    if (!item) throw new Error("Команда настроек отсутствует в меню macOS.");
    item.click();
  });
  const settings = window.getByRole("region", { name: "Настройки", exact: true });
  await expect(settings.getByRole("heading", { name: "Настройки", exact: true })).toBeFocused();
  await expect(right).toHaveCount(0);
  await expect(chats).toBeHidden();
  await settings.getByRole("tab", { name: "Оформление", exact: true }).click();
  await expect(settings.getByRole("textbox", { name: "Как изменить оформление" })).toBeVisible();
  if (artifacts) await window.screenshot({ path: join(artifacts, "orbit-settings-screen-fixture.png") });
  await settings.getByRole("tab", { name: "Библиотека компонентов", exact: true }).click();
  const library = settings.getByRole("tabpanel", { name: "Библиотека компонентов", exact: true });
  await library.getByRole("button", { name: "Добавить: Статус", exact: true }).click();
  const newTab = rail.getByRole("button", { name: "Статус", exact: true });
  const preview = window.locator(".canvas-draft-card").filter({ has: window.getByRole("button", { name: "Применить", exact: true }) });
  await expect(settings).toHaveCount(0);
  await expect(preview).toBeVisible();
  await expect(newTab).toHaveCount(0);
  await expect(right).toHaveCount(0);
  assert.deepEqual(await window.evaluate(() => window.orbitDesktop.canvasRead()), layout.reset);
  await preview.getByRole("button", { name: "Применить", exact: true }).click();
  await expect(preview).toHaveCount(0);
  const addedComponent = await window.evaluate(() => window.orbitDesktop.canvasRead());
  assert.equal(addedComponent.design.tabs[0].nativeComponent, "status");
  assert.equal(addedComponent.rev, layout.reset.rev + 1);
  await newTab.click();
  const savedComponent = window.getByRole("region", { name: "Статус", exact: true });
  await expect(savedComponent).toBeVisible();
  await expect(newTab).toHaveAttribute("aria-current", "true");
  await chatsButton.click();
  await expect(savedComponent).toHaveCount(0);
  await expect(window.getByTestId("harness-signal")).toBeVisible();
  await window.getByRole("button", { name: /\/layout Изменить интерфейс/ }).click();
  const appearance = window.getByRole("dialog", { name: "Оформление", exact: true });
  await appearance.getByRole("button", { name: "Отменить", exact: true }).click();
  await appearance.getByRole("button", { name: "Закрыть", exact: true }).click();
  await expect(newTab).toHaveCount(0);
  const frameWorker = pathToFileURL(join(desktopResources, "canvas-frame-worker.mjs")).href;
  await app.evaluate(async (_, url) => {
    const { Worker } = process.getBuiltinModule("node:worker_threads");
    const assert = process.getBuiltinModule("node:assert/strict");
    async function check(source, execute) {
      const worker = new Worker(new URL(url), { workerData: { source }, execArgv: [], env: {} });
      try {
        const request = (elapsedMs, state) => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("Кадр фона не построен.")), 3000);
          worker.once("error", err => { clearTimeout(timeout); reject(err); });
          worker.once("message", output => {
            clearTimeout(timeout);
            resolve(output === null ? null : JSON.parse(output));
          });
          worker.postMessage(JSON.stringify({ elapsedMs, viewport: { width: 900, height: 640 }, seed: 33, state }));
        });
        await execute(request);
      } finally { await worker.terminate(); }
    }
    await check(`function frame({elapsedMs, state}) {
      if (typeof process !== "undefined" || typeof require !== "undefined" || typeof fetch !== "undefined") throw Error("Host API");
      return { state: (state ?? 0) + 1, glyphs: [{ x: 0.3, y: elapsedMs / 1000, glyph: "*", color: "accent", size: 12 }] };
    }`, async request => {
      const first = await request(100, null);
      const next = await request(200, first.state);
      assert.equal(first.glyphs[0].y, 0.1);
      assert.equal(next.glyphs[0].y, 0.2);
      assert.equal(next.state, 2);
    });
    await check("function frame() { while (true) {} }", async request => assert.equal(await request(0, null), null));
  }, frameWorker);
  const workerTest = join(working, "extensions-worker.cjs");
  const workerEntry = join(desktopResources, "worker.mjs");
  await build({
    entryPoints: ["tests/desktop/extensions-worker.ts"], outfile: workerTest,
    bundle: true, platform: "node", format: "cjs", external: ["electron"],
    define: { "import.meta.url": JSON.stringify(pathToFileURL(workerEntry).href) },
  });
  await app.evaluate(async (_, [module, worker, dataDir]) => {
    const require = process.getBuiltinModule("node:module").createRequire(module);
    const { join } = process.getBuiltinModule("node:path");
    const { verifyMcpWorker, verifySkillImportWorker, verifySkillScriptRuntime } = require(module);
    await verifyMcpWorker(worker, join(dataDir, "mcp-profile"));
    await verifySkillImportWorker(worker, join(dataDir, "skill-profile"), join(dataDir, "skills"));
    await verifySkillScriptRuntime(worker);
  }, [
    workerTest,
    workerEntry,
    working,
  ]);
  await verifyHistory(executablePath, join(working, "history-profile"));
  await verifyDocumentDrop(executablePath);
  await verifyMcpOAuth(executablePath, join(working, "mcp-oauth-profile"), artifacts);
  process.stdout.write("Проверены Electron, SQLite FTS5, файлы и перетаскивание, отдельные экраны чатов и настроек, библиотека компонентов и IPC оформления, история трасс и OAuth MCP после перезапуска, импорт и исполнение скрипта скилла.\n");
} finally {
  await app?.close();
  await rm(working, { recursive: true, force: true });
}
