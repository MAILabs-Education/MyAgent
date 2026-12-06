import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ChatMessage } from '../src/shared/contracts.js';
import { defaultLayout, type DesktopBridge, type DesktopChatDetail, type DesktopRetry, type RunRecord } from '../src/shared/desktop.js';

const original = 'Сверь исходные материалы.\n\nДобавь выводы.';
const unsent = 'Это новый, ещё не отправленный черновик.';
const partial = 'Сохранённая часть предыдущего ответа.';
const streaming = 'Ответ на повторённый запрос.';
const failure = 'Приложение перезапустилось во время ответа. Можно отправить запрос снова.';

async function openRetryFixture(page: Page, options: { settings: 'saved' | 'legacy' | 'missing'; planEnabled?: boolean }) {
  const retry: DesktopRetry = {
    runId: 'earlier-run', error: { code: 'interrupted', message: failure },
    ...(options.settings !== 'legacy' && { settings: { model: options.settings === 'saved' ? 'saved-model' : 'removed-model', web: false, skills: ['saved-skill'] } }),
  };
  const chat: DesktopChatDetail = {
    id: 'retry-chat', title: 'Проверка повтора', updatedAt: '2026-12-05T13:00:00.000Z', documents: [], retry,
    messages: [
      { id: 'earlier-user', role: 'user', text: original, tools: [], sources: [] },
      { id: retry.runId, role: 'assistant', status: 'failed', text: partial, tools: [], sources: [] },
    ],
  };
  const retryCalls: string[][] = [];
  const sendCalls: unknown[] = [];
  await page.exposeFunction('recordRetry', (...args: string[]) => { retryCalls.push(args); });
  await page.exposeFunction('recordSend', (...args: unknown[]) => { sendCalls.push(args); });
  await page.addInitScript(({ chat, layout, planEnabled, original, streaming }) => {
    const records: RunRecord[] = [];
    const listeners = new Set<(record: RunRecord) => void>();
    const runId = 'retry-run';
    let acknowledge: (() => void) | undefined;
    const fixture = window as unknown as {
      orbitDesktop: Partial<DesktopBridge>;
      recordRetry(...args: string[]): Promise<void>;
      recordSend(...args: unknown[]): Promise<void>;
      replyToRetry(): void;
      finishRetry(): void;
    };
    function emit(event: RunRecord['event']) {
      const record = { runId, seq: records.length + 1, event };
      records.push(record);
      for (const listener of listeners) listener(record);
    }
    fixture.orbitDesktop = {
      session: async () => ({ authenticated: true, planEnabled, usageUrl: 'https://orbit.example.test/usage' }),
      models: async () => [{ slug: 'saved-model', displayName: 'Исходная модель' }, { slug: 'current-model', displayName: 'Другая модель' }],
      listChats: async () => [chat],
      getChat: async () => structuredClone(chat),
      startRun: async (...args) => { await fixture.recordSend(...args); throw new Error('Запущена обычная отправка'); },
      retryRun: async (...args) => {
        const accepted = new Promise<void>(resolve => { acknowledge = resolve; });
        await fixture.recordRetry(...args);
        chat.activeRunId = runId;
        chat.messages.push({ id: 'retry-user', role: 'user', text: original, tools: [], sources: [] });
        emit({ type: 'run.started', runId });
        emit({ type: 'text.delta', delta: streaming });
        await accepted;
        return { runId };
      },
      runEvents: async (id, after = 0) => records.filter(record => record.runId === id && record.seq > after),
      onRunEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      layout: async () => ({ active: { rev: 0, label: 'Вид Orbit', layout }, canUndo: false, canRedo: false }),
      onLayoutChange: () => () => {},
      extensions: async () => ({ skills: [{ name: 'current-skill', description: 'Проверочный скилл', enabled: true }], servers: [] }),
    };
    fixture.replyToRetry = () => acknowledge?.();
    fixture.finishRetry = () => {
      const message: ChatMessage = { id: runId, role: 'assistant', status: 'completed', text: streaming, tools: [], sources: [] };
      chat.messages.push(message);
      delete chat.activeRunId;
      delete chat.retry;
      emit({ type: 'run.finished', status: 'completed', message });
    };
  }, { chat, layout: defaultLayout, planEnabled: options.planEnabled ?? true, original, streaming });
  await page.goto('/desktop.html');
  await expect(page.getByText(partial, { exact: true })).toBeVisible();
  return { retryCalls, sendCalls };
}

test('retries the saved attempt by ID without replacing the unsent draft or current settings', async ({ page }) => {
  const fixture = await openRetryFixture(page, { settings: 'saved' });
  const attempt = page.getByRole('article').filter({ hasText: partial });
  const retry = attempt.getByRole('button', { name: 'Повторить запрос', exact: true });
  const composer = page.getByTestId('harness-composer');
  const prompt = composer.getByRole('textbox', { name: 'Запрос агенту' });
  const model = page.getByRole('combobox', { name: 'Модель' });
  const web = composer.getByRole('button', { name: 'Веб' });
  await expect(attempt.getByText('Прервано перезапуском', { exact: true })).toBeVisible();
  await expect(attempt.getByText(failure, { exact: true })).toBeVisible();
  await expect(attempt).toContainText('Исходная модель');
  await expect(attempt).toContainText('saved-skill');
  await model.selectOption('current-model');
  await web.click();
  await composer.locator('summary').click();
  await composer.getByRole('checkbox', { name: 'current-skill' }).check();
  await prompt.fill(unsent);

  await retry.click();
  await expect.poll(() => fixture.retryCalls.length).toBe(1);
  const [[chatId, runId, requestId, ...unexpected]] = fixture.retryCalls;
  expect([chatId, runId]).toEqual(['retry-chat', 'earlier-run']);
  expect(requestId).toMatch(/^[a-f0-9-]{36}$/u);
  expect(unexpected).toHaveLength(0);
  await expect(retry).toBeDisabled();
  await prompt.press('Enter');
  expect(fixture.sendCalls).toHaveLength(0);
  await page.evaluate(() => (window as unknown as { replyToRetry(): void }).replyToRetry());

  await expect(page.getByTestId('harness-run')).toContainText(streaming);
  await expect(prompt).toHaveValue(unsent);
  await expect(model).toHaveValue('current-model');
  await expect(web).toHaveAttribute('aria-pressed', 'true');
  await expect(composer.locator('summary')).toContainText('Скиллы (1)');
  await expect(composer.getByRole('button', { name: 'Остановить' })).toBeVisible();
  await expect(attempt.getByRole('button', { name: 'Повторить запрос', exact: true })).toHaveCount(0);

  await page.evaluate(() => (window as unknown as { finishRetry(): void }).finishRetry());
  await expect(page.getByTestId('harness-run')).toHaveCount(0);
  await expect(page.getByText(streaming, { exact: true })).toBeVisible();
  await expect(attempt).toBeVisible();
  await expect(prompt).toHaveValue(unsent);
  expect(fixture.retryCalls).toHaveLength(1);
  expect(fixture.sendCalls).toHaveLength(0);
});

for (const settings of ['legacy', 'missing'] as const) {
  test(`recovers the exact prompt without sending when retry settings are ${settings}`, async ({ page }) => {
    const fixture = await openRetryFixture(page, { settings });
    const attempt = page.getByRole('article').filter({ hasText: partial });
    const restore = attempt.getByRole('button', { name: 'В поле ввода', exact: true });
    const prompt = page.getByRole('textbox', { name: 'Запрос агенту' });
    await expect(attempt.getByRole('button', { name: 'Повторить запрос', exact: true })).toHaveCount(0);
    await prompt.fill(unsent);
    await expect(restore).toBeDisabled();
    await expect(prompt).toHaveValue(unsent);
    await prompt.clear();
    await restore.click();
    await expect(prompt).toHaveValue(original);
    await expect(prompt).toBeFocused();
    expect(fixture.retryCalls).toHaveLength(0);
    expect(fixture.sendCalls).toHaveLength(0);
  });
}

test('keeps a configured retry disabled before the user enables plan access', async ({ page }) => {
  const fixture = await openRetryFixture(page, { settings: 'saved', planEnabled: false });
  const attempt = page.getByRole('article').filter({ hasText: partial });
  await expect(attempt.getByRole('button', { name: 'Повторить запрос', exact: true })).toBeDisabled();
  expect(fixture.retryCalls).toHaveLength(0);
  expect(fixture.sendCalls).toHaveLength(0);
});
