import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { _electron as electron, expect } from "@playwright/test";
import { startMcpOAuthFixture } from "../fixtures/mcp-oauth-server.ts";

export async function verifyMcpOAuth(executablePath, profile, artifacts) {
  const fixture = await startMcpOAuthFixture(35);
  const launch = () => electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--use-mock-keychain"],
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  const name = "Проверка OAuth";
  let app;
  try {
    app = await launch();
    await expect((await app.firstWindow()).getByTestId("harness-shell")).toBeVisible();
    // Seed an isolated, authenticated account without an inference scope or a real token.
    await app.evaluate(async ({ app, safeStorage }, expectedProfile) => {
      const { realpath, writeFile } = process.getBuiltinModule("node:fs/promises");
      const { createHash } = process.getBuiltinModule("node:crypto");
      const { join } = process.getBuiltinModule("node:path");
      if (await realpath(app.getPath("userData")) !== await realpath(expectedProfile)) throw new Error("Wrong OAuth test profile");
      const clientId = "fixture-client";
      const subject = "fixture-subject";
      const account = {
        id: createHash("sha256").update(clientId + "\0" + subject).digest("base64url"), clientId, subject, profile: {},
        tokens: { scope: "", accessToken: "fixture-account-only", expiresAt: Date.now() + 3600000 },
      };
      const sealed = await safeStorage.encryptStringAsync(JSON.stringify({ activeId: account.id, registrations: [account] }));
      await writeFile(join(expectedProfile, "auth", "accounts.encrypted"), sealed, { mode: 0o600, flag: "wx" });
    }, profile);
    await app.close();
    app = await launch();
    const page = await app.firstWindow();
    const session = await page.evaluate(() => window.orbitDesktop.session());
    assert.equal(session.authenticated, true);
    assert.equal(session.planEnabled, false);

    await app.evaluate(({ shell }) => {
      shell.openExternal = async (url) => { globalThis.orbitFixtureAuthorization = url; };
    });
    await page.getByRole("navigation", { name: "Левая навигация" }).getByRole("button", { name: "Настройки", exact: true }).click();
    const settings = page.getByRole("region", { name: "Настройки", exact: true });
    await settings.getByRole("tab", { name: "MCP-серверы", exact: true }).click();
    const panel = settings.getByRole("tabpanel", { name: "MCP-серверы", exact: true });
    await panel.getByRole("button", { name: "+ Подключить MCP" }).click();
    await panel.getByLabel("Имя", { exact: true }).fill(name);
    await panel.getByLabel("Транспорт", { exact: true }).selectOption("http");
    await panel.getByLabel("Адрес", { exact: true }).fill(fixture.url);
    await panel.getByRole("checkbox", { name: "Включить подключение" }).check();
    await panel.getByRole("button", { name: "Сохранить и подключить" }).click();
    await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Войти через браузер" }).click();
    await expect(panel.getByRole("status")).toContainText("Ожидаю входа в браузере");
    const browserUrl = () => app.evaluate(() => globalThis.orbitFixtureAuthorization ?? "");
    await expect.poll(browserUrl).toContain(fixture.origin + "/authorize?");
    if (artifacts) await page.screenshot({ path: join(artifacts, "orbit-mcp-oauth-fixture.png") });
    await fixture.authorizeInBrowser(new URL(await browserUrl()));
    await expect(panel.getByText("Доступ OAuth сохранён", { exact: true })).toBeVisible();
    await expect(panel.getByRole("checkbox", { name: "Подключён", exact: true })).toBeChecked();
    assert.equal(fixture.registrations, 1);
    assert.equal(fixture.refreshCount(), 0);

    const vaultDir = join(profile, "mcp-oauth");
    const vaultFiles = await readdir(vaultDir);
    assert.equal(vaultFiles.length, 1);
    const sealed = await readFile(join(vaultDir, vaultFiles[0]));
    assert.ok(!sealed.includes("first-token") && !sealed.includes("first-refresh"));

    await app.close();
    app = undefined;
    // Ensure the original grant is now within the 30-second refresh window.
    await setTimeout(5500);
    for (let restart = 0; restart < 2; restart++) {
      app = await launch();
      const next = await app.firstWindow();
      const state = await next.evaluate(() => window.orbitDesktop.extensions());
      const server = state.servers.find(candidate => candidate.name === name);
      assert.equal(server?.connected, true);
      assert.deepEqual(server.credential, { type: "oauth" });
      assert.equal(server.tools.find(tool => tool.name === "echo")?.enabled, false);
      assert.doesNotMatch(JSON.stringify(state), /new-token|new-refresh|oauth:[\da-f-]{36}/u);
      assert.equal(fixture.refreshCount(), 1);
      assert.equal(fixture.registrations, 1);
      if (restart === 1) {
        await next.evaluate(serverId => window.orbitDesktop.deleteMcp(serverId), server.id);
        assert.deepEqual(await readdir(vaultDir), []);
      }
      await app.close();
      app = undefined;
    }
  } finally {
    try { await app?.close(); }
    finally { await fixture.close(); }
  }
}
