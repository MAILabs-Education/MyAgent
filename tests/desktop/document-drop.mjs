import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron as electron, expect } from "@playwright/test";

export async function dispatchFileDrop(page, files) {
  const zone = page.getByTestId("document-drop-zone");
  const overlay = page.getByTestId("document-drop-overlay");
  await expect(zone).toBeVisible();
  const bounds = await zone.boundingBox();
  assert.ok(bounds);
  const drag = {
    x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2),
    data: { items: [], files, dragOperationsMask: 1 },
  };
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchDragEvent", { ...drag, type: "dragEnter" });
    await cdp.send("Input.dispatchDragEvent", { ...drag, type: "dragOver" });
    await expect(overlay).toBeVisible();
    await cdp.send("Input.dispatchDragEvent", { ...drag, type: "drop" });
    await expect(overlay).toBeHidden();
  } finally { await cdp.detach(); }
}

export async function verifyDocumentDrop(executablePath) {
  const directory = await mkdtemp(join(tmpdir(), "orbit-document-drop-"));
  const profile = join(directory, "profile");
  const accepted = "drop-checklist.md";
  const rejected = "drop-unsupported.zip";
  const syntheticName = "renderer-only.txt";
  const syntheticPath = join(directory, syntheticName);
  const files = [join(directory, accepted), join(directory, rejected)];
  const launch = () => electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`, "--use-mock-keychain", "--disable-background-networking"],
    env: { ...process.env, PATH: "/usr/bin:/bin" },
  });
  let app;
  try {
    await Promise.all([
      writeFile(files[0], "# Чек-лист\n\n- Проверить вложение в нативном окне.\n"),
      writeFile(files[1], "Файл с неподдерживаемым расширением.\n"),
      writeFile(syntheticPath, "Содержимое контрольного файла.\n"),
    ]);
    app = await launch();
    await expect((await app.firstWindow()).getByTestId("harness-shell")).toBeVisible();
    await app.evaluate(async ({ app, safeStorage }, expectedProfile) => {
      const { realpath, writeFile } = process.getBuiltinModule("node:fs/promises");
      const { createHash } = process.getBuiltinModule("node:crypto");
      const { join } = process.getBuiltinModule("node:path");
      if (await realpath(app.getPath("userData")) !== await realpath(expectedProfile)) throw new Error("Wrong document drop test profile");
      const clientId = "fixture-drop-client";
      const subject = "fixture-drop-subject";
      const account = {
        id: createHash("sha256").update(clientId + "\0" + subject).digest("base64url"), clientId, subject, profile: {},
        tokens: { scope: "", accessToken: "fixture-account-only", expiresAt: Date.now() + 3600000 },
      };
      const sealed = await safeStorage.encryptStringAsync(JSON.stringify({ activeId: account.id, registrations: [account] }));
      await writeFile(join(expectedProfile, "auth", "accounts.encrypted"), sealed, { mode: 0o600, flag: "wx" });
    }, profile);
    await app.close();
    app = undefined;

    app = await launch();
    const page = await app.firstWindow();
    const session = await page.evaluate(() => window.orbitDesktop.session());
    assert.equal(session.authenticated, true);
    assert.equal(session.planEnabled, false);

    // Enable composer controls while keeping the main process account's actual inference scope empty.
    await app.evaluate(({ ipcMain }, session) => {
      ipcMain.removeHandler("orbit:signIn");
      ipcMain.handle("orbit:signIn", () => ({ ok: true, value: { ...session, planEnabled: true } }));
      ipcMain.removeHandler("orbit:models");
      ipcMain.handle("orbit:models", () => ({ ok: true, value: [{ slug: "fixture", displayName: "Тестовая модель" }] }));
    }, session);
    await page.getByTestId("desktop-connection").click({ timeout: 5000 });
    const connection = page.getByRole("dialog", { name: "Подключение", exact: true });
    await connection.getByTestId("desktop-sign-in").click({ timeout: 5000 });
    await expect(connection.getByText("Тестовая модель", { exact: true })).toBeVisible();
    await connection.getByRole("button", { name: "Закрыть", exact: true }).click({ timeout: 5000 });

    await expect(page.getByRole("combobox", { name: "Модель" })).toHaveValue("fixture");
    assert.equal((await page.evaluate(() => window.orbitDesktop.session())).planEnabled, false);
    const other = await page.evaluate(() => window.orbitDesktop.createChat());
    const prompt = "Сверь этот чек-лист.";
    const composer = page.getByRole("textbox", { name: "Запрос агенту" });
    await composer.fill(prompt);

    await dispatchFileDrop(page, files);
    await expect(page.getByRole("list", { name: "Вложения" }).getByText(accepted)).toBeVisible();
    const notice = page.getByRole("alert").filter({ hasText: rejected });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("Добавлено 1 из 2");
    await expect(notice).not.toContainText(directory);
    await expect(composer).toHaveValue(prompt);

    const chats = await page.evaluate(() => window.orbitDesktop.listChats());
    assert.equal(chats.length, 2);
    const target = chats.find(chat => chat.id !== other.id);
    assert.ok(target);
    const documents = await page.evaluate(async ({ target, other }) => {
      const [attached, unrelated] = await Promise.all([window.orbitDesktop.getChat(target), window.orbitDesktop.getChat(other)]);
      return { attached: attached.documents, unrelated: unrelated.documents };
    }, { target: target.id, other: other.id });
    assert.deepEqual(documents.attached.map(doc => doc.name), [accepted]);
    assert.deepEqual(documents.unrelated, []);
    assert.ok(!JSON.stringify(documents).includes(directory));

    const failures = await page.evaluate(async ({ id, path, name }) => {
      const file = new File(["Только в JavaScript"], name, { type: "text/plain" });
      Object.defineProperty(file, "path", { value: path });
      const inputs = [[file], [{ name, path }]];
      const replies = await Promise.allSettled(inputs.map(async input => window.orbitDesktop.attachDroppedDocuments(id, input)));
      return replies.map(reply => reply.status === "rejected" ? String(reply.reason) : null);
    }, { id: target.id, path: syntheticPath, name: syntheticName });
    for (const failure of failures) {
      assert.match(failure, /Перетащите обычный файл из Finder/u);
      assert.ok(!failure.includes(directory));
    }
    const detail = await page.evaluate(id => window.orbitDesktop.getChat(id), target.id);
    assert.deepEqual(detail.documents, documents.attached);
  } finally {
    try { await app?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

if (import.meta.main) {
  await verifyDocumentDrop(resolve("release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit"));
  process.stdout.write("Проверено нативное перетаскивание документов в Orbit.\n");
}
