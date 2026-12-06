import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { DocumentInfo } from '../src/shared/contracts.js';
import { defaultLayout, type DesktopBridge, type DesktopChatDetail } from '../src/shared/desktop.js';

const first: DesktopChatDetail = { id: 'first', title: 'Первый диалог', updatedAt: '2026-12-05', documents: [], messages: [] };
const second: DesktopChatDetail = { id: 'second', title: 'Второй диалог', updatedAt: '2026-12-05', documents: [], messages: [] };

async function openDropFixture(page: Page, { planEnabled = true, hold = false } = {}) {
  const calls: { id: string; names: string[] }[] = [];
  let releaseDrop = () => {};
  const ready = hold ? new Promise<void>(resolve => { releaseDrop = resolve; }) : Promise.resolve();
  await page.exposeFunction('recordDrop', async (id: string, names: string[]) => { calls.push({ id, names }); await ready; });
  await page.addInitScript(({ first, second, planEnabled, layout }) => {
    const chats = [first, second];
    const fixture = window as unknown as { orbitDesktop: Partial<DesktopBridge>; recordDrop(id: string, names: string[]): Promise<void> };
    fixture.orbitDesktop = {
      session: async () => ({ authenticated: true, planEnabled, usageUrl: 'https://orbit.example.test/usage' }),
      models: async () => [{ slug: 'fixture', displayName: 'Тестовая модель' }],
      layout: async () => ({ active: { rev: 0, label: 'Вид Orbit', layout }, canUndo: false, canRedo: false }),
      onLayoutChange: () => () => {},
      onRunEvent: () => () => {},
      extensions: async () => ({ skills: [], servers: [] }),
      listChats: async () => chats.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
      getChat: async id => {
        const chat = chats.find(candidate => candidate.id === id);
        if (!chat) throw new Error('Диалог не найден.');
        return structuredClone(chat);
      },
      attachDroppedDocuments: async (id, files) => {
        await fixture.recordDrop(id, Array.from(files, file => file.name));
        const chat = chats.find(candidate => candidate.id === id);
        if (!chat) throw new Error('Диалог не найден.');
        const added: DocumentInfo[] = [];
        const rejected: { name: string; message: string }[] = [];
        for (const file of files) {
          if (!/\.(pdf|md|txt)$/u.test(file.name)) {
            rejected.push({ name: file.name, message: 'Поддерживаются только PDF, MD и TXT.' });
            continue;
          }
          added.push({ id: file.name, name: file.name });
        }
        chat.documents.push(...added);
        return { added, rejected };
      },
      startRun: async () => { throw new Error('Вложения не должны запускать запрос.'); },
    };
  }, { first, second, layout: defaultLayout, planEnabled });
  await page.goto('/desktop.html');
  await expect(page.getByRole('heading', { name: first.title, exact: true })).toBeVisible();
  return { calls, releaseDrop };
}

async function transferFiles(page: Page, names: string[]) {
  return page.evaluateHandle(names => {
    const dataTransfer = new DataTransfer();
    for (const name of names) dataTransfer.items.add(new File(['fixture'], name));
    return dataTransfer;
  }, names);
}

test('drops local files together, explains partial rejection and preserves the unsent draft', async ({ page }) => {
  const fixture = await openDropFixture(page);
  const zone = page.getByTestId('document-drop-zone');
  const overlay = zone.getByTestId('document-drop-overlay');
  const prompt = zone.getByRole('textbox', { name: 'Запрос агенту' });
  const transfer = await transferFiles(page, ['заметки.md', 'текст.txt', 'картинка.png']);
  await prompt.fill('Ещё не отправлено.');
  await zone.dispatchEvent('dragenter', { dataTransfer: transfer });
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText('PDF');
  await expect(overlay).toContainText('MD');
  await expect(overlay).toContainText('TXT');
  await expect(overlay).toContainText('10 МБ');
  await expect(overlay).toContainText('Найденные фрагменты могут передаваться модели');
  await prompt.dispatchEvent('dragenter', { dataTransfer: transfer });
  await zone.dispatchEvent('dragleave', { dataTransfer: transfer });
  await expect(overlay).toBeVisible();
  await prompt.dispatchEvent('dragover', { dataTransfer: transfer });
  await prompt.dispatchEvent('drop', { dataTransfer: transfer });
  await expect(overlay).toHaveCount(0);
  await expect.poll(() => fixture.calls).toEqual([{ id: first.id, names: ['заметки.md', 'текст.txt', 'картинка.png'] }]);
  await expect(zone.getByRole('list', { name: 'Вложения' })).toContainText('заметки.md');
  await expect(zone.getByRole('list', { name: 'Вложения' })).toContainText('текст.txt');
  await expect(zone.getByRole('alert')).toContainText('картинка.png');
  await expect(zone.getByRole('alert')).toContainText('Поддерживаются только PDF, MD и TXT.');
  await expect(prompt).toHaveValue('Ещё не отправлено.');
  await expect(zone.getByTestId('harness-run')).toHaveCount(0);
});

test('cancels the overlay, ignores strings and rejects more than five files before IPC', async ({ page }) => {
  const fixture = await openDropFixture(page);
  const zone = page.getByTestId('document-drop-zone');
  const overlay = zone.getByTestId('document-drop-overlay');
  const link = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'обычный текст');
    transfer.setData('text/uri-list', 'https://orbit.example.test/fixture');
    return transfer;
  });
  await zone.dispatchEvent('dragenter', { dataTransfer: link });
  await expect(overlay).toHaveCount(0);
  const protectedDrop = (transfer: Awaited<ReturnType<typeof transferFiles>>) => page.evaluate(transfer => {
    const event = new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true });
    return !document.body.dispatchEvent(event);
  }, transfer);
  expect(await protectedDrop(link)).toBe(true);

  const file = await transferFiles(page, ['заметки.md']);
  await zone.dispatchEvent('dragenter', { dataTransfer: file });
  await expect(overlay).toBeVisible();
  await zone.dispatchEvent('dragleave', { dataTransfer: file });
  await expect(overlay).toHaveCount(0);
  for (const cancel of [() => page.keyboard.press('Escape'), () => page.evaluate(() => window.dispatchEvent(new Event('blur'))),
    () => page.evaluate(() => window.dispatchEvent(new Event('dragend')))]) {
    await zone.dispatchEvent('dragenter', { dataTransfer: file });
    await expect(overlay).toBeVisible();
    await cancel();
    await expect(overlay).toHaveCount(0);
  }
  expect(await protectedDrop(file)).toBe(true);

  const oversizedBatch = await transferFiles(page, Array.from({ length: 6 }, (_, index) => `файл-${index}.md`));
  await zone.dispatchEvent('dragenter', { dataTransfer: oversizedBatch });
  await zone.dispatchEvent('drop', { dataTransfer: oversizedBatch });
  await expect(zone.getByRole('alert')).toContainText('Перетащите до пяти файлов за раз');
  await expect(overlay).toHaveCount(0);
  expect(fixture.calls).toHaveLength(0);
  await expect(page).toHaveURL(/\/desktop\.html$/u);
});

test('writes the original chat only when switching during a pending drop', async ({ page }) => {
  const fixture = await openDropFixture(page, { hold: true });
  const zone = page.getByTestId('document-drop-zone');
  const chats = page.getByRole('complementary', { name: 'История чатов', exact: true });
  const openChat = (title: string) => chats.getByRole('button', { name: title, exact: true }).click();
  try {
    const transfer = await transferFiles(page, ['заметки.md']);
    await zone.dispatchEvent('drop', { dataTransfer: transfer });
    await expect.poll(() => fixture.calls).toEqual([{ id: first.id, names: ['заметки.md'] }]);
    await openChat(second.title);
    await expect(zone.getByRole('heading', { name: second.title, exact: true })).toBeVisible();
    await zone.getByRole('textbox', { name: 'Запрос агенту' }).fill('Другой черновик.');
  } finally { fixture.releaseDrop(); }
  await expect(zone.getByRole('button', { name: 'Файл', exact: true })).toBeEnabled();
  await expect(zone.getByText('заметки.md', { exact: true })).toHaveCount(0);
  await expect(zone.getByRole('textbox', { name: 'Запрос агенту' })).toHaveValue('Другой черновик.');
  await openChat(first.title);
  await expect(zone.getByRole('list', { name: 'Вложения' })).toContainText('заметки.md');
});

test('keeps drop disabled when plan access is absent', async ({ page }) => {
  const fixture = await openDropFixture(page, { planEnabled: false });
  const zone = page.getByTestId('document-drop-zone');
  const transfer = await transferFiles(page, ['заметки.md']);
  await zone.dispatchEvent('dragenter', { dataTransfer: transfer });
  await expect(zone.getByTestId('document-drop-overlay')).toHaveCount(0);
  await zone.dispatchEvent('drop', { dataTransfer: transfer });
  expect(fixture.calls).toHaveLength(0);
  await expect(zone.getByRole('button', { name: 'Файл', exact: true })).toBeDisabled();
});
