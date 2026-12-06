import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron } from "@playwright/test";
import { build } from "esbuild";
import electronBinary from "electron";

const directory = await mkdtemp(join(tmpdir(), "orbit-widget-smoke-"));
let requests = 0;
const canary = createServer((_request, reply) => {
  requests += 1;
  reply.end("not a widget resource");
});
let app;
try {
  await new Promise((done, reject) => {
    canary.once("error", reject);
    canary.listen(0, "127.0.0.1", done);
  });
  const entry = join(directory, "fixture.mjs");
  await build({
    absWorkingDir: process.cwd(), bundle: true, format: "esm", platform: "node", external: ["electron"], outfile: entry,
    stdin: { resolveDir: process.cwd(), contents: `
      import { app, BrowserWindow, protocol } from "electron";
      import { createCanvasGuests } from "./src/desktop/canvas/guest.ts";
      import { canvasAppearance } from "./src/shared/canvas-appearance.ts";
      protocol.registerSchemesAsPrivileged([{scheme:"orbit-widget", privileges:{standard:true,secure:true}}]);
      app.whenReady().then(async () => {
        const owner = new BrowserWindow({ show: false, webPreferences: {
          preload: ${JSON.stringify(resolve("src/desktop/preload.cjs"))}, sandbox: true, contextIsolation: true,
        } });
        await owner.loadURL("data:text/html,<title>Orbit guest fixture</title><textarea aria-label=Host></textarea>");
        let state = { value: null, version: 0 };
        const guests = createCanvasGuests({
          preloadPath: ${JSON.stringify(resolve("src/desktop/canvas/guest-preload.cjs"))},
          readState: async () => state,
          writeState: async (_owner, _tab, _schema, expectedVersion, value) => {
            if (expectedVersion !== state.version) throw new Error("Write conflict");
            state = { value, version: expectedVersion + 1 };
            return { version: state.version };
          },
        });
        globalThis.canvasFixture = {
          async mount(draftId, js, theme) {
            await guests.mount(owner, {
              tab: { id: "counter", title: "Test counter", stateVersion: 1,
                html: "<button id=change type=button>Изменить значение</button><output></output>",
                css: '@namespace url("http://www.w3.org/1999/xhtml"); button { color: rgb(128, 0, 0); }' +
                  'output { color: var(--orbit-accent); } body.override { background-color: #132031; }', js },
              draftId, revision: 1, ownerId: "fixture",
              environment: { theme: theme.preset, locale: "ru-RU", appearance: canvasAppearance(theme) },
              bounds: { x: 200, y: 30, width: 400, height: 300 },
            });
          },
          state: () => state,
          guestCount: () => owner.contentView.children.filter(view => view.webContents?.getURL().startsWith("orbit-widget://")).length,
        };
      });
    ` },
  });
  app = await electron.launch({ executablePath: electronBinary, args: [entry, `--user-data-dir=${join(directory, "profile")}`] });
  const host = await app.firstWindow({ timeout: 10_000 });
  const code = `
    const change = document.getElementById("change");
    const finish = document.querySelector("output");
    change.addEventListener("click", async () => {
      const { value, version } = await window.orbitCanvas.getState();
      const next = (value || 0) + 1;
      await window.orbitCanvas.setState({ value: next, expectedVersion: version });
      finish.value = String(next);
    });
    fetch("http://127.0.0.1:${canary.address().port}/canary").catch(() => undefined);
  `;
  const paper = { preset: "paper" };
  const custom = { preset: "paper", colors: { surface: "#f7ecde", ink: "#252237", muted: "#55344c", accent: "#6e376f", onAccent: "#ffffff" } };
  const mount = (draftId, js = code, theme = paper) => app.evaluate(async (_, input) =>
    globalThis.canvasFixture.mount(input.draftId, input.js, input.theme), { draftId, js, theme });
  const snapshot = () => app.evaluate(async electron => {
    const contents = electron.webContents.getAllWebContents();
    const guest = contents.find(item => item.getURL().startsWith("orbit-widget://") && item.getURL().endsWith("/"));
    const host = contents.find(item => item.getURL().startsWith("data:text/html"));
    if (!guest || !host) throw new Error("Missing renderer");
    const result = await guest.executeJavaScript(`(async () => ({
      style: getComputedStyle(document.getElementById("change")).color,
      background: getComputedStyle(document.body).backgroundColor,
      ink: getComputedStyle(document.body).color,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      controlBorder: getComputedStyle(document.getElementById("change")).borderTopColor,
      controlRadius: getComputedStyle(document.getElementById("change")).borderTopLeftRadius,
      accent: getComputedStyle(document.querySelector("output")).color,
      node: typeof process,
      orbit: typeof window.orbitDesktop,
      file: typeof showOpenFilePicker,
      network: typeof RTCPeerConnection,
      methods: Object.keys(window.orbitCanvas).sort(),
      environment: await window.orbitCanvas.getEnvironment()
    }))()`);
    return { ...result, guestPid: guest.getOSProcessId(), hostPid: host.getOSProcessId() };
  });
  const click = () => app.evaluate(async electron => {
    const guest = electron.webContents.getAllWebContents().find(item => item.getURL().startsWith("orbit-widget://") && item.getURL().endsWith("/"));
    if (!guest) throw new Error("Missing guest");
    return guest.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("Counter did not update")), 3000);
      const output = document.querySelector("output");
      const observer = new MutationObserver(() => {
        observer.disconnect();
        clearTimeout(deadline);
        resolve(Number(output.value));
      });
      observer.observe(output, { childList: true });
      document.getElementById("change").click();
    })`);
  });

  await mount(undefined);
  const initial = await snapshot();
  assert.equal(await host.evaluate(() => typeof window.orbitDesktop), "object");
  assert.notEqual(initial.guestPid, initial.hostPid);
  assert.equal(initial.style, "rgb(128, 0, 0)");
  assert.equal(initial.background, "rgb(252, 251, 247)");
  assert.equal(initial.ink, "rgb(28, 48, 44)");
  assert.equal(initial.colorScheme, "light");
  assert.equal(initial.controlBorder, "rgb(135, 157, 148)");
  assert.equal(initial.controlRadius, "6px");
  assert.equal(initial.accent, "rgb(9, 101, 84)");
  assert.equal(initial.node, "undefined");
  assert.equal(initial.orbit, "undefined");
  assert.equal(initial.file, "undefined");
  assert.equal(initial.network, "undefined");
  assert.deepEqual(initial.methods, ["getEnvironment", "getState", "setState"]);
  assert.equal(initial.environment.theme, "paper");
  assert.equal(initial.environment.locale, "ru-RU");
  assert.equal(initial.environment.preview, false);
  assert.equal(initial.environment.appearance.colorScheme, "light");
  assert.equal(initial.environment.appearance.tokens.bg, "#fcfbf7");
  assert.equal(await click(), 1);
  assert.deepEqual(await app.evaluate(() => globalThis.canvasFixture.state()), { value: 1, version: 1 });
  await mount("preview", code, custom);
  const preview = await snapshot();
  assert.equal(preview.background, "rgb(247, 236, 222)");
  assert.equal(preview.ink, "rgb(37, 34, 55)");
  assert.equal(preview.style, "rgb(128, 0, 0)");
  assert.equal(preview.accent, "rgb(110, 55, 111)");
  assert.equal(preview.environment.preview, true);
  assert.equal(preview.environment.appearance.tokens.bg, custom.colors.surface);
  assert.equal(preview.environment.appearance.tokens.accent, custom.colors.accent);
  assert.equal(await click(), 1);
  assert.equal(await click(), 2);
  assert.deepEqual(await app.evaluate(() => globalThis.canvasFixture.state()), { value: 1, version: 1 });
  await mount(undefined, `${code}\ndocument.body.classList.add("override");`);
  assert.equal((await snapshot()).background, "rgb(19, 32, 49)");
  assert.equal(await click(), 2);
  await assert.rejects(mount(undefined, "throw new Error('test widget');"));
  assert.equal(await app.evaluate(() => globalThis.canvasFixture.guestCount()), 0);
  const slow = mount(undefined, "const end = Date.now() + 7000; while (Date.now() < end) {}");
  await assert.rejects(slow);
  assert.equal(await app.evaluate(() => globalThis.canvasFixture.guestCount()), 0);
  await host.getByRole("textbox").fill("Orbit продолжает принимать ввод", { timeout: 3000 });
  assert.equal(requests, 0);
  console.log("Orbit guest smoke passed");
} finally {
  try { await app?.close(); }
  finally {
    if (canary.listening) await new Promise((done, reject) => canary.close(error => error ? reject(error) : done()));
    await rm(directory, { recursive: true, force: true });
  }
}
