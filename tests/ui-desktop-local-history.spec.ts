import { expect, test, type Page } from '@playwright/test'
import { join } from 'node:path'
import type { ChatDetail, SessionInfo } from '../src/shared/contracts.js'
import { defaultLayout, type DesktopBridge, type DesktopChatSummary } from '../src/shared/desktop.js'

const chats: (ChatDetail & DesktopChatSummary)[] = [
  { id: 'local-recent', title: 'Свежий локальный диалог', updatedAt: '2026-12-05T13:00:00.000Z', documents: [],
    messages: [{ id: 'recent-reply', role: 'assistant', text: 'Сохранённый свежий ответ', tools: [], sources: [], status: 'completed' }] },
  { id: 'local-old', title: 'Предыдущий локальный диалог', updatedAt: '2026-12-04T13:00:00.000Z', documents: [],
    messages: [{ id: 'previous-reply', role: 'assistant', text: 'Сохранённый предыдущий ответ', tools: [], sources: [], status: 'completed' }] },
]

async function openLocalHistory(page: Page, authenticated = true, catalog = chats, initialPlan = false) {
  await page.addInitScript(({ chats, defaultLayout, authenticated, initialPlan }) => {
    const calls: string[] = []
    let planEnabled = initialPlan
    const session = (): SessionInfo => ({ authenticated, planEnabled, usageUrl: 'https://chatgpt.com/settings/usage' })
    const bridge: Pick<DesktopBridge, 'session' | 'layout' | 'extensions' | 'models' | 'listChats' | 'getChat' |
      'signIn' | 'startRun' | 'onLayoutChange' | 'onRunEvent' | 'setChatPinned'> = {
      session: async () => ({ ...session() }),
      layout: async () => ({ active: { rev: 0, layout: defaultLayout, label: 'Стандартный вид' }, canUndo: false, canRedo: false }),
      extensions: async () => ({ skills: [], servers: [] }),
      models: async () => {
        calls.push('models')
        if (!planEnabled) throw new Error('Model catalog requires an enabled plan')
        return [{ slug: 'fixture', displayName: 'Тестовая модель' }]
      },
      listChats: async () => {
        calls.push('listChats')
        return chats.map(({ id, title, updatedAt, pinned, project }) => ({ id, title, updatedAt, pinned, project }))
      },
      setChatPinned: async (id, pinned) => {
        calls.push(`setChatPinned:${id}:${pinned}`)
        const chat = chats.find(chat => chat.id === id)
        if (!chat) throw new Error('Диалог не найден')
        chat.pinned = pinned
      },
      getChat: async (id) => {
        calls.push(`getChat:${id}`)
        return structuredClone(chats.find(chat => chat.id === id)!)
      },
      signIn: async (options) => {
        calls.push(`enablePlan:${options?.enablePlan}`)
        planEnabled = true
        return session()
      },
      startRun: async () => {
        calls.push('startRun')
        throw new Error('History fixture must not start a run')
      },
      onLayoutChange: () => () => {},
      onRunEvent: () => () => {},
    }
    Object.defineProperty(window, 'orbitDesktop', { value: bridge })
    Object.defineProperty(window, 'orbitLocalHistoryCalls', { value: calls })
  }, { chats: catalog, defaultLayout, authenticated, initialPlan })
  await page.goto('/desktop.html')
  await expect(page.getByTestId('harness-shell')).toBeVisible()
  return () => page.evaluate(() => (window as typeof window & { orbitLocalHistoryCalls: string[] }).orbitLocalHistoryCalls)
}

async function enablePlan(page: Page) {
  await page.getByTestId('desktop-connection').click()
  const account = page.getByRole('dialog')
  await account.getByTestId('desktop-sign-in').click()
  await expect(account.getByText('Тестовая модель', { exact: true })).toBeVisible()
  await account.getByRole('button', { name: 'Закрыть' }).click()
}

async function captureWorkspace(page: Page, name: string) {
  const destination = process.env.ORBIT_DESKTOP_CAPTURE_DIR
  const original = page.viewportSize()
  if (!destination || !original) return
  for (const viewport of [{ width: 900, height: 640 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport)
    await page.screenshot({ path: join(destination, `${name}-${viewport.width}.png`) })
  }
  await page.setViewportSize(original)
}

test('opens authenticated local history without a model and preserves the selected chat on plan activation', async ({ page }) => {
  const calls = await openLocalHistory(page)
  await expect(page.getByText('Сохранённый свежий ответ')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Модель' })).toBeDisabled()
  const history = page.getByRole('complementary', { name: 'История чатов', exact: true })
  await history.getByRole('button', { name: 'Предыдущий локальный диалог', exact: true }).click()
  await expect(page.getByText('Сохранённый предыдущий ответ')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Запрос агенту' })
  await draft.fill('Черновик предыдущего диалога')
  await expect(page.getByRole('button', { name: 'Отправить' })).toBeDisabled()
  expect(await calls()).toEqual(['listChats', 'getChat:local-recent', 'getChat:local-old'])

  await enablePlan(page)
  await expect(page.getByRole('combobox', { name: 'Модель' })).toHaveValue('fixture')
  await expect(page.getByText('Сохранённый предыдущий ответ')).toBeVisible()
  await expect(draft).toHaveValue('Черновик предыдущего диалога')
  expect((await calls()).filter(call => call === 'models' || call.startsWith('enablePlan') || call === 'startRun')).toEqual(['enablePlan:true', 'models'])
})

test('keeps a blank draft when the same authenticated account enables its plan', async ({ page }) => {
  await openLocalHistory(page)
  await expect(page.getByText('Сохранённый свежий ответ')).toBeVisible()
  await page.getByRole('navigation', { name: 'Левая навигация' }).getByRole('button', { name: 'Новый диалог', exact: true }).click()
  const draft = page.getByRole('textbox', { name: 'Запрос агенту' })
  await draft.fill('Черновик нового диалога')
  await enablePlan(page)
  await expect(page.getByRole('combobox', { name: 'Модель' })).toHaveValue('fixture')
  await expect(page.getByRole('heading', { name: 'Новый диалог', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Черновик нового диалога')
})

test('does not open history for a signed-out desktop session', async ({ page }) => {
  const calls = await openLocalHistory(page, false)
  const connect = page.getByRole('button', { name: 'Подключить ChatGPT', exact: true })
  await expect(connect).toBeVisible()
  await expect(connect).toHaveCount(1)
  await expect(page.getByRole('textbox', { name: 'Запрос агенту' })).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Модель' })).toHaveCount(0)
  await expect(page.getByRole('complementary', { name: 'Правая панель' })).toHaveCount(0)
  await expect(page.getByText('Сохранённый свежий ответ')).toHaveCount(0)
  await captureWorkspace(page, 'orbit-onboarding')
  expect(await calls()).toEqual([])
})

test('searches, groups, pins and hides adjacent chat history without leaving the dialog', async ({ page }) => {
  const [recent, previous] = chats
  const project = { id: 'myagent', name: 'Проект MyAgent' }
  const catalog = [
    { ...recent, title: 'План релиза', pinned: true },
    { ...previous, title: 'Сверка отчёта', project },
    { ...previous, id: 'research', title: 'Дизайн приложения', project,
      updatedAt: '2026-12-03T13:00:00.000Z' },
    { ...previous, id: 'misc', title: 'Публичные источники', updatedAt: '2026-12-02T13:00:00.000Z' },
  ]
  const calls = await openLocalHistory(page, true, catalog, true)
  await page.setViewportSize({ width: 900, height: 640 })
  const history = page.getByRole('complementary', { name: 'История чатов', exact: true })
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const toggle = rail.getByRole('button', { name: 'Чаты', exact: true })
  const search = history.getByRole('searchbox', { name: 'Найти чат', exact: true })
  const pinned = history.getByRole('region', { name: 'Закреплённые', exact: true })
  const folder = history.getByRole('region', { name: project.name, exact: true })
  const loose = history.getByRole('region', { name: 'Без проекта', exact: true })
  const row = history.getByRole('button', { name: 'Сверка отчёта', exact: true })
  const conversation = page.getByRole('region', { name: 'Диалог', exact: true })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(pinned.getByRole('button', { name: 'План релиза', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(folder.getByRole('button', { name: 'Дизайн приложения', exact: true })).toBeVisible()
  await expect(loose.getByRole('button', { name: 'Публичные источники', exact: true })).toBeVisible()
  await expect(conversation.getByRole('heading', { name: 'План релиза', exact: true })).toBeVisible()
  await captureWorkspace(page, 'orbit-chat-history')

  const groupToggle = folder.getByRole('button', { name: project.name, exact: true })
  await groupToggle.press('Enter')
  await expect(groupToggle).toHaveAttribute('aria-expanded', 'false')
  await expect(row).toBeHidden()
  await search.fill('myagent')
  await expect(row).toBeVisible()
  await expect(loose).toHaveCount(0)
  await row.press('Enter')
  await expect(conversation.getByRole('heading', { name: 'Сверка отчёта', exact: true })).toBeVisible()
  await expect(row).toHaveAttribute('aria-current', 'page')
  const draft = conversation.getByRole('textbox', { name: 'Запрос агенту' })
  await draft.fill('Уточнение к отчёту')
  await history.getByRole('button', { name: 'Скрыть историю чатов', exact: true }).click()
  await expect(history).toBeHidden()
  await expect(toggle).toBeFocused()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(draft).toHaveValue('Уточнение к отчёту')
  await toggle.press('Enter')
  await expect(search).toHaveValue('myagent')
  await search.fill('')
  await expect(groupToggle).toHaveAttribute('aria-expanded', 'false')
  await groupToggle.press('Enter')

  const pin = folder.getByRole('button', { name: 'Закрепить чат «Сверка отчёта»', exact: true })
  await pin.press('Enter')
  const unpin = pinned.getByRole('button', { name: 'Открепить чат «Сверка отчёта»', exact: true })
  await expect(unpin).toBeFocused()
  await expect(row).toHaveAttribute('aria-current', 'page')
  await unpin.press('Enter')
  await expect(pin).toBeFocused()
  await expect(draft).toHaveValue('Уточнение к отчёту')
  await search.fill('несуществующий диалог')
  await expect(history.getByRole('status')).toHaveText('Чаты не найдены.')
  expect((await calls()).filter(call => call.startsWith('setChatPinned:'))).toEqual([
    'setChatPinned:local-old:true', 'setChatPinned:local-old:false',
  ])
})
