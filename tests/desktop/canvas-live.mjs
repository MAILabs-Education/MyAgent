import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { _electron as electron, expect } from "@playwright/test";
import { build } from "esbuild";

if (!process.argv.includes("--consented")) {
  throw new Error("Проверка использует текущий план ChatGPT и создаёт диалог. Для запуска укажите --consented.");
}

const profile = process.env.ORBIT_CANVAS_LIVE_PROFILE ?? join(homedir(), "Library", "Application Support", "Orbit");
const executablePath = resolve(process.env.ORBIT_CANVAS_LIVE_EXECUTABLE ?? "release-desktop/Orbit-darwin-arm64/Orbit.app/Contents/MacOS/Orbit");
const only = process.argv.find(argument => argument.startsWith("--only="))?.slice("--only=".length);
if (only && !["advanced-calendar", "calendar", "snow", "style"].includes(only)) throw new Error("Неизвестный сценарий проверки Canvas.");
const resume = process.argv.includes("--resume-calendar");
if (resume && only !== "calendar") throw new Error("--resume-calendar используется вместе с --only=calendar.");
const resumeAdvanced = process.argv.includes("--resume-advanced-calendar");
if (resumeAdvanced && only !== "advanced-calendar") throw new Error("--resume-advanced-calendar используется вместе с --only=advanced-calendar.");
const label = randomUUID().slice(0, 6).toUpperCase();
let tabTitle = `Календарь Orbit ${label}`;
const eventTitle = `Проверка календаря ${label}`;
const editedTitle = `Обновлённое событие ${label}`;
const previewTitle = `Только предпросмотр ${label}`;
const exact = (name) => ({ name, exact: true });
let app;
let page;
let baseline;
let applied = 0;

async function open(reducedMotion = "no-preference") {
  app = await electron.launch({ executablePath, args: [`--user-data-dir=${profile}`] });
  page = await app.firstWindow();
  await page.waitForURL("orbit://app/desktop.html");
  await page.emulateMedia({ reducedMotion });
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setContentSize(1240, 820);
    window.focus();
  });
  const session = await page.evaluate(() => window.orbitDesktop.session());
  assert.equal(session.planEnabled, true, "Для проверки нужен авторизованный ChatGPT с доступом к моделям.");
}

function readCanvas() {
  return page.evaluate(() => window.orbitDesktop.canvasRead());
}

function listChats() {
  return page.evaluate(() => window.orbitDesktop.listChats());
}

async function submit(prompt, chatId) {
  const before = chatId ? undefined : new Set((await listChats()).map(chat => chat.id));
  const composer = page.getByRole("textbox", exact("Запрос агенту"));
  await composer.fill(prompt);
  await composer.press("Enter");
  if (!chatId) {
    await expect.poll(async () => {
      const created = (await listChats()).filter(chat => !before.has(chat.id));
      if (created.length === 1) chatId = created[0].id;
      return created.length;
    }).toBe(1);
  }
  const readChat = () => page.evaluate(id => window.orbitDesktop.getChat(id), chatId);
  await expect.poll(async () => {
    const detail = await readChat();
    const reply = detail.messages.at(-1);
    return detail.messages.at(-2)?.text === prompt && reply?.role === "assistant" ? reply.status : undefined;
  }, { timeout: 130_000 }).toMatch(/^(completed|failed|cancelled)$/u);
  const detail = await readChat();
  const run = detail.messages.at(-1);
  assert.equal(run.status, "completed", detail.retry?.error?.message);
  assert.ok(run.tools.some(step => step.tool === "orbit.author_interface" && step.status === "completed"));
  const draft = detail.canvasDrafts?.[run.id];
  assert.ok(draft, "Ответ агента должен содержать доступный черновик.");
  return { chatId, draft };
}

async function previewDraft() {
  const card = page.locator(".message-assistant .canvas-draft-card")
    .filter({ has: page.getByRole("button", exact("Посмотреть изменения")) }).last();
  await card.getByRole("button", exact("Посмотреть изменения")).click();
  const opened = draftCard();
  await expect(opened.getByRole("button", exact("Применить"))).toBeVisible({ timeout: 15_000 });
  await expect(opened.getByRole("button", exact("Вернуться"))).toBeVisible();
}

const draftCard = () => page.locator(".message-assistant .canvas-draft-card")
  .filter({ has: page.getByRole("button", exact("Применить")) });

async function applyDraft() {
  await draftCard().getByRole("button", exact("Применить")).click({ timeout: 20_000 });
  const expectedRev = baseline.rev + applied + 1;
  await expect.poll(async () => (await readCanvas()).rev).toBe(expectedRev);
  applied++;
  await expect(page.getByRole("button", exact("Применить"))).toHaveCount(0);
  return readCanvas();
}

async function guest(script) {
  return app.evaluate(async ({ webContents }, source) => {
    const widget = webContents.getAllWebContents().find(item => /^orbit-widget:\/\/[^/]+\/$/u.test(item.getURL()));
    if (!widget) return null;
    return widget.executeJavaScript(source);
  }, script);
}

const accessibleName = `function accessibleName(element) {
  const ids = element.getAttribute('aria-labelledby');
  const label = ids?.trim().split(/\\s+/u).map(id => document.getElementById(id)?.textContent || '').join(' ');
  const nativeLabel = Array.from(element.labels || []).map(node => node.textContent).join(' ');
  const submitLabel = element.matches('input[type=submit]') ? element.value : undefined;
  return (label || element.getAttribute('aria-label') || nativeLabel || submitLabel || element.textContent).trim();
}`;

function guestClick(name) {
  return guest(`(() => {
    ${accessibleName}
    const label = ${JSON.stringify(name)};
    const buttons = Array.from(document.querySelectorAll('button, input[type=submit], [role=button]')).filter(el =>
      el.checkVisibility() && (accessibleName(el) === label || el.textContent.trim() === label));
    const modal = document.querySelector('dialog[open], [role=alertdialog]:not([hidden]), [role=dialog][aria-modal=true]:not([hidden])');
    const button = buttons.find(el => modal?.contains(el)) ?? buttons[0];
    if (!button) throw new Error('В календаре не найдена кнопка ' + label);
    button.click();
    return true;
  })()`);
}

function guestFill(name, value, action) {
  return guest(`(() => {
    ${accessibleName}
    const label = ${JSON.stringify(name)};
    const buttons = Array.from(document.querySelectorAll('button, input[type=submit], [role=button]'));
    const button = buttons.find(el => el.checkVisibility() && accessibleName(el) === ${JSON.stringify(action)});
    const fields = Array.from(document.querySelectorAll('input, textarea')).filter(el => el.checkVisibility() && accessibleName(el) === label);
    const form = button?.form ?? button?.closest('form');
    const panel = button?.closest('dialog, [role=dialog]');
    const input = fields.find(el => form && el.form === form) ?? fields.find(el => panel?.contains(el)) ?? fields[0];
    if (!input) return false;
    input.value = ${JSON.stringify(value)};
    for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
    return true;
  })()`);
}

const guestText = () => guest("document.body.innerText");
const guestVersion = () => guest("window.orbitCanvas.getState().then(state => state.version)");
const canvasRail = () => page.getByRole("navigation", exact("Левая навигация"));
const calendarTab = () => canvasRail().getByRole("button", exact(tabTitle));
const calendarScreen = () => page.getByRole("region", exact(tabTitle));
const background = (preview = false) => (preview ? draftCard() : page.locator(".conversation > .canvas-background"))
  .getByTestId("canvas-background");
const frameNumber = (preview = false) => background(preview).getAttribute("data-frame").then(Number);

async function calendarReady(preview = false) {
  if (preview) await expect(calendarTab()).toHaveCount(0);
  else await expect(calendarTab()).toHaveAttribute("aria-current", "true");
  const host = (preview ? draftCard() : calendarScreen()).getByTestId("canvas-guest-host");
  await host.scrollIntoViewIfNeeded();
  await expect(host).toBeInViewport();
  await expect.poll(() => guest("window.orbitCanvas?.getEnvironment().then(environment => environment.preview)"), { timeout: 15_000 }).toBe(preview);
  await expect.poll(guestText).toBeTruthy();
}

async function enterEvent(title, action) {
  const before = await guestVersion();
  if (action === "Добавить событие" && !await guestFill("Название события", title, action)) {
    assert.equal(await guestClick(action), true);
    action = "Сохранить событие";
  }
  await expect.poll(() => guestFill("Название события", title, action)).toBe(true);
  assert.equal(await guestClick(action), true);
  await expect.poll(guestText).toContain(title);
  await expect.poll(guestVersion).toBeGreaterThan(before);
}

async function assertSnowFalls(source) {
  const worker = pathToFileURL(resolve(executablePath, "../../Resources/app/desktop/canvas-frame-worker.mjs")).href;
  const sample = await app.evaluate(async (_, { worker, source }) => {
    const { Worker } = process.getBuiltinModule("node:worker_threads");
    const { once } = process.getBuiltinModule("node:events");
    const renderer = new Worker(new URL(worker), { workerData: { source }, execArgv: [], env: {} });
    async function frame(elapsedMs, state) {
      const result = once(renderer, "message", { signal: AbortSignal.timeout(3000) });
      renderer.postMessage(JSON.stringify({ elapsedMs, viewport: { width: 900, height: 640 }, seed: 33, state }));
      const [encoded] = await result;
      return JSON.parse(encoded);
    }
    try {
      const first = await frame(250, null);
      return { from: first.glyphs, to: (await frame(500, first.state)).glyphs };
    } finally { await renderer.terminate(); }
  }, { worker, source });
  let descending = 0;
  let rising = 0;
  for (const [index, before] of sample.from.entries()) {
    const after = sample.to[index];
    if (!after || after.glyph !== before.glyph || Math.abs(after.x - before.x) > .05) continue;
    const y = after.y - before.y;
    if (y > .001 && y < .3) descending++;
    if (y < -.001 && y > -.3) rising++;
  }
  assert.ok(descending > rising && descending > 2, "ASCII-снежинки должны двигаться вниз между кадрами.");
}

async function assertReducedMotion(revision) {
  await app.close();
  app = undefined;
  await open("reduce");
  assert.equal((await readCanvas()).rev, revision);
  await expect.poll(frameNumber, { timeout: 15_000 }).toBeGreaterThan(0);
  const staticFrame = await frameNumber();
  await wait(450);
  assert.equal(await frameNumber(), staticFrame);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(frameNumber).toBeGreaterThan(staticFrame);
}

async function verifyStyle(model) {
  const { draft } = await submit("Генератор чисел под дизайн orbit");
  assert.deepEqual(await readCanvas(), baseline);
  const preview = await page.evaluate(id => window.orbitDesktop.canvasPreview(id), draft.id);
  assert.deepEqual(preview.design.theme, baseline.design.theme);
  await previewDraft();
  await draftCard().getByTestId("canvas-guest-host").scrollIntoViewIfNeeded();
  await expect(draftCard().getByRole("button", exact("Применить"))).toBeEnabled({ timeout: 15_000 });
  const shell = await page.getByTestId("harness-shell").evaluate(node => {
    const style = getComputedStyle(node);
    return { scheme: style.colorScheme, colors: Object.fromEntries(["bg", "ink", "accent"].map(key =>
      [key, style.getPropertyValue("--" + key).trim()])) };
  });
  const widget = await guest(`(() => {
    const style = getComputedStyle(document.documentElement);
    const palette = ["bg", "rail", "panel", "well", "raised", "accent-low"].map(key =>
      style.getPropertyValue("--orbit-" + key).trim());
    const sample = document.createElement("canvas").getContext("2d");
    const rgba = color => {
      sample.clearRect(0, 0, 1, 1);
      sample.fillStyle = color;
      sample.fillRect(0, 0, 1, 1);
      return [...sample.getImageData(0, 0, 1, 1).data].join(",");
    };
    const colors = new Set(palette.map(rgba));
    const surfaces = [document.body, ...document.body.querySelectorAll("*")].filter(element => {
      const { width, height } = element.getBoundingClientRect();
      return width >= innerWidth * .6 && height >= 75;
    }).map(element => rgba(getComputedStyle(element).backgroundColor)).filter(color => !color.endsWith(",0"));
    return { scheme: style.colorScheme,
      colors: Object.fromEntries(["bg", "ink", "accent"].map(key => [key, style.getPropertyValue("--orbit-" + key).trim()])),
      matchesSurface: surfaces.length > 0 && surfaces.every(color => colors.has(color)),
    };
  })()`);
  assert.deepEqual(widget, { ...shell, matchesSurface: true });
  assert.equal(await guest(`(async () => {
    const button = [...document.querySelectorAll("button")].find(node => /сгенер|генерир|generate|случайн/i.test((node.getAttribute("aria-label") || "") + " " + node.textContent));
    if (!button) return false;
    const value = () => document.body.innerText + [...document.querySelectorAll("input, output")].map(node => node.value).join("|");
    const first = value();
    for (let attempt = 0; attempt < 3; attempt++) {
      button.click();
      await new Promise(resolve => setTimeout(resolve, 120));
      if (value() !== first) return true;
    }
    return false;
  })()`), true, "Кнопка генератора должна обновить результат.");
  assert.deepEqual(await readCanvas(), baseline);
  console.log(JSON.stringify({ kind: "canvas-style", model: model.slug, theme: baseline.design.theme.preset, ...widget, generated: true }));
}

const advancedTitle = "Календарь+";
const advancedPrompt = `Создай новый холст «Календарь+». Заполни ширину Orbit: сетка дат слева, повестка дня справа, в узком окне друг под другом. Выразительный заголовок месяца, тонкие линии, отмеченное сегодня, цветные метки событий, цвета текущей темы.
Режимы «Месяц», «Неделя», «Повестка» с aria-pressed, кнопка «Сегодня», поле «Поиск событий», фильтр «Категория». Локальные события с датой, временем, категорией и заметкой. Действия «Новое событие», «Редактировать», «Удалить». Для удаления покажи в виджете кнопку «Подтвердить удаление» и отмену. В форме поле «Название события» и кнопка «Сохранить», дата по умолчанию выбранная. Сохраняй через orbitCanvas.
Сделай компактный функциональный HTML/CSS/JS и покажи черновик.`;

async function openCalendarFixture(directory, width, height) {
  app = await electron.launch({
    executablePath, args: [`--user-data-dir=${directory}`, "--use-mock-keychain", "--disable-background-networking"],
  });
  page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }, { width, height }) => BrowserWindow.getAllWindows()[0].setContentSize(width, height), { width, height });
  await canvasRail().getByRole("button", exact(advancedTitle)).click();
  const screen = page.getByRole("region", exact(advancedTitle));
  const canvas = screen.getByTestId("canvas-guest-host");
  await expect(canvas).toBeInViewport({ ratio: .99 });
  assert.deepEqual(await canvas.boundingBox(), await screen.boundingBox());
  await expect.poll(guestText).toBeTruthy();
}

async function captureCalendar(name) {
  const directory = process.env.ORBIT_CALENDAR_EVIDENCE_DIR;
  if (!directory) return;
  await guest("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))");
  await mkdir(directory, { recursive: true });
  const png = await app.evaluate(async ({ webContents }) => {
    const widget = webContents.getAllWebContents().find(view => /^orbit-widget:\/\/[^/]+\/$/u.test(view.getURL()));
    return (await widget.capturePage()).toPNG().toString("base64");
  });
  await writeFile(join(directory, name + ".png"), Buffer.from(png, "base64"));
}

async function calendarAction(name) {
  assert.equal(await guestClick(name), true, `Кнопка «${name}» доступна в календаре.`);
}

function selectCategory(category, inForm) {
  return guest(`(() => {
    ${accessibleName}
    const select = [...document.querySelectorAll("select")].find(node => node.checkVisibility() &&
      accessibleName(node).startsWith("Категория") && Boolean(node.closest("form")) === ${inForm});
    const option = [...(select?.options ?? [])].find(item => item.textContent.trim() === ${JSON.stringify(category)});
    if (!option) return false;
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
}

async function saveCalendarEvent(title, openEditor, category) {
  const version = await guestVersion();
  await calendarAction(openEditor);
  if (category) assert.equal(await selectCategory(category, true), true);
  assert.equal(await guestFill("Название события", title, "Сохранить"), true);
  await calendarAction("Сохранить");
  await expect.poll(guestVersion).toBe(version + 1);
  await expect.poll(() => guest(`(() => {
    ${accessibleName}
    return ![...document.querySelectorAll("input")].some(node => node.checkVisibility() && accessibleName(node) === "Название события");
  })()`)).toBe(true);
  await expect.poll(guestText).toContain(title);
}

async function verifyAdvancedCalendar(model) {
  const draft = resumeAdvanced ? await page.evaluate(async prompt => {
    const [chat] = await window.orbitDesktop.listChats();
    const detail = await window.orbitDesktop.getChat(chat.id);
    if (detail.messages.at(-2)?.text !== prompt) return null;
    return detail.canvasDrafts?.[detail.messages.at(-1)?.id];
  }, advancedPrompt) : (await submit(advancedPrompt)).draft;
  assert.ok(draft, "В последнем проверочном чате нет черновика «Календарь+».");
  const preview = await page.evaluate(id => window.orbitDesktop.canvasPreview(id), draft.id);
  const tab = preview.design.tabs.find(tab => tab.title === advancedTitle && !baseline.design.tabs.some(old => old.id === tab.id));
  assert.ok(tab?.html && tab.css && tab.js, "Календарь содержит сгенерированные HTML, CSS и JS.");
  assert.deepEqual(preview.design.tabs.filter(saved => saved.id !== tab.id), baseline.design.tabs);
  assert.deepEqual(preview.design.theme, baseline.design.theme);
  assert.deepEqual(preview.design.background, baseline.design.background);
  await previewDraft();
  const host = draftCard().getByTestId("canvas-guest-host");
  await host.scrollIntoViewIfNeeded();
  await expect(host).toBeInViewport();
  await expect(draftCard().getByRole("button", exact("Применить"))).toBeEnabled({ timeout: 15_000 });
  await expect(canvasRail().getByRole("button", exact(advancedTitle))).toHaveCount(0);
  assert.deepEqual(await readCanvas(), baseline);

  await app.close();
  app = undefined;
  const directory = await mkdtemp(join(tmpdir(), "orbit-calendar-review-"));
  try {
    const storeEntry = join(directory, "canvas-store.mjs");
    await build({ entryPoints: ["src/desktop/canvas/store.ts"], outfile: storeEntry, bundle: true, platform: "node", format: "esm" });
    const { createCanvasStore } = await import(pathToFileURL(storeEntry).href);
    const db = new DatabaseSync(join(directory, "orbit.sqlite"));
    try {
      const store = createCanvasStore(db);
      const fixtureDraft = store.prepare("signed-out", 0, [
        { type: "setTheme", theme: preview.design.theme },
        { type: "createTab", title: tab.title, html: tab.html, css: tab.css, js: tab.js, stateVersion: tab.stateVersion },
      ], preview.summary);
      store.commitLocalDraft("signed-out", fixtureDraft);
      store.apply("signed-out", fixtureDraft.id);
    } finally { db.close(); }
    await openCalendarFixture(directory, 1240, 820);
    await captureCalendar("calendar-empty");
    for (const mode of ["Неделя", "Повестка", "Месяц"]) {
      await calendarAction(mode);
      const escaped = JSON.stringify(mode);
      await expect.poll(() => guest(`(() => {
        ${accessibleName}
        return [...document.querySelectorAll("button")].find(node => accessibleName(node) === ${escaped})?.getAttribute("aria-pressed");
      })()`)).toBe("true");
    }
    await calendarAction("Сегодня");
    const initialVersion = await guestVersion();
    await calendarAction("Новое событие");
    assert.equal(await guest(`(() => { ${accessibleName} return accessibleName(document.activeElement); })()`), "Название события");
    await calendarAction("Сохранить");
    await expect.poll(guestVersion).toBe(initialVersion);
    assert.equal(await guest("document.activeElement.validity.valueMissing"), true);
    await calendarAction("Отмена");
    await saveCalendarEvent("Планирование недели", "Новое событие");
    await saveCalendarEvent("Планирование спринта", "Редактировать");
    await saveCalendarEvent("Дизайн-ревью", "Новое событие", "Личное");
    await captureCalendar("calendar-wide");
    assert.equal(await guestFill("Поиск событий", "спринта"), true);
    await expect.poll(guestText).not.toContain("Дизайн-ревью");
    assert.equal(await guestFill("Поиск событий", ""), true);
    assert.equal(await selectCategory("Личное", false), true);
    await expect.poll(guestText).toContain("Дизайн-ревью");
    await expect.poll(guestText).not.toContain("Планирование спринта");
    await app.close();
    app = undefined;

    await openCalendarFixture(directory, 960, 680);
    await expect.poll(guestText).toContain("Планирование спринта");
    await expect.poll(guestText).toContain("Дизайн-ревью");
    await captureCalendar("calendar-narrow");
    const previousVersion = await guestVersion();
    await calendarAction("Удалить");
    await expect.poll(() => guestVersion()).toBe(previousVersion);
    await calendarAction("Подтвердить удаление");
    await expect.poll(guestVersion).toBe(previousVersion + 1);
    console.log(JSON.stringify({ kind: "canvas-advanced-calendar", model: model.slug,
      tab: tab.title, fullCanvas: true, modes: ["Месяц", "Неделя", "Повестка"], search: true, categoryFilter: true,
      added: true, edited: true, deleted: true, persisted: true, previewOnly: true }));
  } finally {
    await app?.close();
    app = undefined;
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  await open();
  baseline = await readCanvas();
  if (only !== "style") {
    assert.ok(baseline.design.tabs.length < 6, "Для живой проверки нужен свободный слот пользовательской вкладки.");
    if (only !== "advanced-calendar") {
      assert.ok(!baseline.canRedo || process.env.ORBIT_CANVAS_REPLACE_TEST_REDO === "1", "В профиле есть ветка повтора. Укажите ORBIT_CANVAS_REPLACE_TEST_REDO=1, если её создала эта проверка.");
    }
  }
  const modelSelect = page.getByRole("combobox", exact("Модель"));
  await expect(modelSelect).toBeEnabled({ timeout: 30_000 });
  const models = await page.evaluate(() => window.orbitDesktop.models());
  const override = process.env.ORBIT_LIVE_MODEL;
  const model = override ? models.find(item => item.slug === override) : models.find(item => item.slug.includes("sol")) ?? models[0];
  assert.ok(model, "Нет запрошенной модели ChatGPT для проверки. Доступны " + models.map(model => model.slug).join(", "));
  const calendarModel = override ? model : models.find(item => item.slug === "gpt-6.1-sol") ?? model;
  await modelSelect.selectOption(only === "calendar" || only === "advanced-calendar" ? calendarModel.slug : model.slug);
  if (!resume && !resumeAdvanced) {
    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByRole("heading", exact("Новый диалог"))).toBeVisible();
  }

  let snowy = baseline;
  if (only === "style") await verifyStyle(model);
  if (only === "advanced-calendar") await verifyAdvancedCalendar(calendarModel);
  if (!only || only === "snow") {
    await submit("Измени оформление Orbit. Хочу новогоднюю тему с холодной контрастной палитрой и падающими на фоне снежинками из ASCII-символов * и +. Сделай мягкое движение вниз. Подготовь изменения для предпросмотра, чтобы я мог их применить.");
    assert.deepEqual(await readCanvas(), baseline);
    await previewDraft();
    await expect.poll(() => frameNumber(true), { timeout: 15_000 }).toBeGreaterThan(1);
    await expect.poll(() => background(true).evaluate(canvas => {
      const data = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
      for (let index = 3; index < data.length; index += 4) if (data[index] > 0) return true;
      return false;
    })).toBe(true);
    const firstFrame = await background(true).evaluate(canvas => canvas.toDataURL());
    await expect.poll(() => background(true).evaluate((canvas, first) => canvas.toDataURL() !== first, firstFrame)).toBe(true);
    snowy = await applyDraft();
    assert.notDeepEqual(snowy.design.theme, baseline.design.theme);
    assert.ok(snowy.design.background?.program);
    assert.notEqual(snowy.design.background.program, baseline.design.background?.program);
    await assertSnowFalls(snowy.design.background.program);
    await expect.poll(frameNumber, { timeout: 15_000 }).toBeGreaterThan(1);
    await assertReducedMotion(snowy.rev);
    console.log(JSON.stringify({ kind: "canvas-snow", model: model.slug, themeChanged: true, asciiFallsDown: true, movingFrames: true, applied: true, reducedMotion: true }));
  }

  if (!only || only === "calendar") {
    await page.getByRole("combobox", exact("Модель")).selectOption(calendarModel.slug);
    await verifyCalendar(snowy, calendarModel);
  }
} finally {
  try {
    if (app && baseline && applied > 0) {
      assert.equal((await readCanvas()).rev, baseline.rev + applied, "Во время проверки активное оформление было изменено другим действием.");
      for (let count = 0; count < applied; count++) await page.evaluate(() => window.orbitDesktop.canvasChange("undo"));
      assert.deepEqual((await readCanvas()).design, baseline.design);
    }
  } finally { await app?.close(); }
}

async function verifyCalendar(snowy, model) {
  if (resume) {
    const saved = await page.evaluate(async () => {
      const [chat] = await window.orbitDesktop.listChats();
      const detail = await window.orbitDesktop.getChat(chat.id);
      const message = detail.messages.at(-1);
      const reference = detail.canvasDrafts?.[message?.id];
      return reference && message.tools.some(step => step.tool === "orbit.author_interface") ?
        window.orbitDesktop.canvasPreview(reference.id) : null;
    });
    const calendar = saved?.design.tabs.find(tab => /^Календарь Orbit [A-F0-9]{6}$/u.test(tab.title) &&
      !baseline.design.tabs.some(previous => previous.id === tab.id));
    assert.ok(calendar, "В последнем проверочном чате нет пригодного черновика.");
    tabTitle = calendar.title;
  } else {
    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByRole("heading", exact("Новый диалог"))).toBeVisible();
    await submit(`Добавь вкладку «${tabTitle}» с компактным календарём на месяц и локальными событиями. Выбери сегодня при открытии. Подпиши кнопки «Предыдущий месяц», «Следующий месяц», «Добавить событие», «Редактировать событие», «Сохранить событие» и «Удалить событие». Для добавления и редактирования используй поле «Название события». Удаляй одним нажатием, сохраняй события после перезапуска. Подготовь рабочий и лаконичный черновик.`);
  }
  assert.deepEqual(await readCanvas(), snowy);
  await previewDraft();
  await calendarReady(true);
  await enterEvent(previewTitle, "Добавить событие");
  assert.deepEqual(await readCanvas(), snowy);
  const calendar = await applyDraft();
  const tab = calendar.design.tabs.find(item => item.title === tabTitle);
  assert.ok(tab?.html && tab?.js, "Модель должна подготовить исходники рабочего календаря.");
  await calendarTab().click();
  await calendarReady();
  assert.ok(!(await guestText()).includes(previewTitle));
  const currentMonth = await guestText();
  assert.equal(await guestClick("Следующий месяц"), true);
  await expect.poll(guestText).not.toBe(currentMonth);
  assert.equal(await guestClick("Предыдущий месяц"), true);
  await expect.poll(guestText).toBe(currentMonth);
  await enterEvent(eventTitle, "Добавить событие");
  assert.equal(await guestClick("Редактировать событие"), true);
  await enterEvent(editedTitle, "Сохранить событие");
  assert.ok(!(await guestText()).includes(eventTitle));
  await canvasRail().getByRole("button", exact("Чаты")).click();
  await expect(calendarScreen()).toHaveCount(0);
  await expect(page.getByRole("textbox", exact("Запрос агенту"))).toBeVisible();
  await calendarTab().click();
  await calendarReady();
  await expect.poll(guestText).toContain(editedTitle);

  await app.close();
  app = undefined;
  await open();
  assert.equal((await readCanvas()).rev, calendar.rev);
  await calendarTab().click();
  await calendarReady();
  await expect.poll(guestText).toContain(editedTitle);
  const beforeDelete = await guestVersion();
  assert.equal(await guestClick("Удалить событие"), true);
  await expect.poll(guestText).not.toContain(editedTitle);
  await expect.poll(guestVersion).toBeGreaterThan(beforeDelete);
  console.log(JSON.stringify({ kind: "canvas-calendar", model: model.slug, generatedSource: true, inlinePreview: true, leftNavigation: true, monthNavigation: true, previewStateIsolated: true, eventEdited: true, eventAfterRestart: true, eventDeleted: true }));
}
