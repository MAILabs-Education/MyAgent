import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { ChatDetail, ChatMessage, DocumentInfo, RunEvent, SessionInfo, ToolStep } from '../src/shared/contracts.js'

const session: SessionInfo = {
  authenticated: true,
  planEnabled: true,
  account: { name: 'Студент' },
  usageUrl: 'https://chatgpt.com/settings/usage',
}

const chat: ChatDetail = {
  id: 'chat-1',
  title: 'Проверка чек-листа',
  updatedAt: '2026-12-05T13:00:00.000Z',
  documents: [],
  messages: [],
}

const checklist: DocumentInfo = { id: 'doc-1', name: 'checklist.md' }
const prompt = 'Сверь черновик с требованиями лабораторной MyAgent.'
const toolDocument: ToolStep = { id: 'tool-1', tool: 'documents.search', status: 'completed', summary: 'Чек-лист лабораторной' }
const toolWeb: ToolStep = { id: 'tool-2', tool: 'web_search', status: 'completed', summary: 'MAILabs-Education/MyAgent' }
const answer = 'В черновике уже есть описание проекта [D1]. В README требуется добавить видео и скриншоты.'
const assistant: ChatMessage = {
  id: 'answer-1',
  role: 'assistant',
  text: answer,
  status: 'completed',
  tools: [toolDocument, toolWeb],
  sources: [
    { type: 'document', id: 'D1', name: checklist.name, documentId: checklist.id, location: 'строки 2–3', excerpt: 'Описание проекта уже добавлено.' },
    { type: 'web', id: 'W1', title: 'MyAgent README', url: 'https://github.com/MAILabs-Education/MyAgent#отчёт', start: 46, end: answer.length },
  ],
}

function stream(...events: RunEvent[]) {
  return events.map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

async function setup(page: Page, initialSession = session) {
  let detail = { ...chat }
  let runRequests = 0
  let cancelRequests = 0

  await page.route('**/api/session', route => route.fulfill({ json: initialSession }))
  await page.route('**/api/session/ack', route => route.fulfill({ status: 204 }))
  await page.route('**/api/models', route => route.fulfill({ json: { models: [{ slug: 'test-model', displayName: 'Тестовая модель' }] } }))
  await page.route('**/api/chats', route => route.fulfill({
    json: route.request().method() === 'GET' ? { chats: [chat] } : detail,
  }))
  await page.route('**/api/chats/chat-1', route => route.fulfill({ json: detail }))
  await page.route('**/api/chats/chat-1/documents', route => {
    expect(route.request().postData()).toContain('filename="checklist.md"')
    detail = { ...detail, documents: [checklist] }
    return route.fulfill({ json: checklist })
  })
  await page.route('**/api/chats/chat-1/runs', route => {
    runRequests += 1
    const input = route.request().postDataJSON()
    expect(input).toMatchObject({ prompt, model: 'test-model', requestId: expect.any(String) })
    detail = { ...detail, messages: [{ id: 'user-1', role: 'user', text: input.prompt, sources: [], tools: [] }] }
    return route.fulfill({ json: { runId: 'run-1' } })
  })
  await page.route('**/api/runs/run-1/cancel', route => {
    cancelRequests += 1
    return route.fulfill({ status: 204 })
  })

  return {
    finish: (message?: ChatMessage) => { if (message) detail = { ...detail, messages: [...detail.messages, message] } },
    runCount: () => runRequests,
    cancelCount: () => cancelRequests,
  }
}

async function captured(page: Page, name: string) {
  const directory = process.env.MYAGENT_CAPTURE_DIR
  if (directory) await page.screenshot({ path: join(directory, name) })
}

test('launches the sign-in flow and renders a mouse-reactive ASCII stage', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await setup(page, { ...session, authenticated: false, planEnabled: false, account: undefined })
  let started = false
  await page.route('**/auth/start', route => {
    expect(route.request().postDataJSON()).toEqual({})
    started = true
    return route.fulfill({ json: { url: '/?auth=denied' } })
  })
  await page.goto('/')
  const canvas = page.getByTestId('orbit-canvas')
  const original = await canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())
  await page.mouse.move(1435, 720)
  await expect.poll(() => canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())).not.toBe(original)
  await page.locator('html').dispatchEvent('pointerleave')
  await expect.poll(() => canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())).toBe(original)
  await captured(page, 'orbit-sign-in.png')

  await page.getByRole('button', { name: 'Continue with ChatGPT' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('Вход отменён')
  expect(started).toBe(true)
})

test('loads history, attaches a document and shows actual tool events with clickable citations', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const fixture = await setup(page, { ...session, firstPlanUse: true })
  await page.route('**/api/runs/run-1/events', async route => {
    fixture.finish(assistant)
    return route.fulfill({
      contentType: 'text/event-stream',
      body: stream(
        { type: 'run.started', runId: 'run-1' },
        { type: 'tool.started', step: { ...toolDocument, status: 'running' } },
        { type: 'tool.finished', step: toolDocument },
        { type: 'tool.started', step: { ...toolWeb, status: 'running' } },
        { type: 'tool.finished', step: toolWeb },
        { type: 'text.delta', delta: answer },
        { type: 'run.finished', status: 'completed', message: assistant },
      ),
    })
  })

  await page.goto('/')
  await page.getByRole('button', { name: 'Понятно' }).click()
  await expect(page.getByRole('heading', { name: chat.title })).toBeVisible()
  await captured(page, 'orbit-workspace.png')
  await page.getByRole('button', { name: 'Файл', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('передаёт модели найденные фрагменты')
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Выбрать файл' }).click(),
  ])
  await chooser.setFiles({ name: checklist.name, mimeType: 'text/markdown', buffer: Buffer.from('# Черновик') })
  await expect(page.getByRole('list', { name: 'Файлы диалога' })).toContainText(checklist.name)

  const web = page.getByRole('button', { name: 'Веб-поиск', exact: true })
  await expect(web).toHaveAttribute('aria-pressed', 'false')
  await web.click()
  await expect(web).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('textbox', { name: 'Сообщение' }).fill(prompt)
  await page.getByRole('textbox', { name: 'Сообщение' }).press('Enter')
  const response = page.getByRole('article', { name: 'Ответ Orbit', exact: true })
  await expect(response).toContainText('добавить видео и скриншоты')
  await expect(response.getByRole('link', { name: 'Источник MyAgent README' })).toHaveAttribute('href', 'https://github.com/MAILabs-Education/MyAgent#%D0%BE%D1%82%D1%87%D1%91%D1%82')
  await expect(page.getByRole('complementary', { name: 'Работа агента' })).toContainText('Поиск по документам')
  await expect(page.getByRole('complementary', { name: 'Работа агента' })).toContainText('Веб-поиск')
  await captured(page, 'orbit-sources.png')
  await response.getByRole('button', { name: /Источник checklist.md/ }).click()
  const preview = page.getByRole('dialog', { name: checklist.name })
  await expect(preview).toContainText('Описание проекта уже добавлено')
  await captured(page, 'orbit-document.png')
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)

  await page.reload()
  await expect(page.getByText('В черновике уже есть описание проекта', { exact: false })).toBeVisible()
  expect(fixture.runCount()).toBe(1)
})

test('keeps the composer available at 390px and cancels a running reply', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const fixture = await setup(page)
  let streamUrl: string | undefined
  await page.route('**/api/runs/run-1/events', async route => {
    streamUrl = route.request().url()
    await expect.poll(fixture.cancelCount).toBe(1)
    await route.fulfill({ contentType: 'text/event-stream', body: stream(
      { type: 'run.started', runId: 'run-1' },
      { type: 'run.finished', status: 'cancelled' },
    ) })
  })
  await page.goto('/')
  const field = page.getByRole('textbox', { name: 'Сообщение' })
  await expect(field).toBeInViewport()
  await field.fill(prompt)
  await field.press('Enter')
  const stop = page.getByRole('button', { name: 'Остановить ответ' })
  await expect(stop).toBeInViewport()
  await stop.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('status')).toContainText('Ответ остановлен')
  expect(streamUrl).toContain('/api/runs/run-1/events')
  expect(fixture.cancelCount()).toBe(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  await page.getByText('Журнал инструментов').focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('.trace')).not.toHaveAttribute('open')
  await captured(page, 'orbit-mobile.png')
})

test('resumes SSE with Last-Event-ID and reports invalid files locally', async ({ page, baseURL }) => {
  let reconnectHeader: string | string[] | undefined
  let connections = 0
  let finish: (() => void) | undefined
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    connections += 1
    if (connections === 1) {
      response.end('retry: 60\n' + stream(
        { type: 'run.started', runId: 'run-1' },
        { type: 'text.delta', delta: 'Читаю черновик…' },
      ))
      return
    }
    reconnectHeader = request.headers['last-event-id']
    finish?.()
    const terminal: RunEvent = { type: 'run.finished', status: 'completed', message: assistant }
    response.end('id: 3\ndata: ' + JSON.stringify(terminal) + '\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    await page.route(url => url.origin === origin && url.pathname !== '/api/runs/run-1/events', async route => {
      const current = new URL(route.request().url())
      const url = new URL(current.pathname + current.search, baseURL)
      await route.fulfill({ response: await route.fetch({ url: url.href }) })
    })
    const fixture = await setup(page)
    finish = () => fixture.finish(assistant)
    await page.goto(origin)
    await page.getByTestId('attachment-input').setInputFiles({
      name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('fake'),
    })
    await expect(page.getByRole('alert')).toContainText('Выберите файл PDF, Markdown или TXT')
    const field = page.getByRole('textbox', { name: 'Сообщение' })
    await field.fill(prompt)
    await field.press('Enter')
    await expect(page.getByRole('article', { name: 'Ответ Orbit', exact: true })).toContainText('добавить видео и скриншоты')
    expect(reconnectHeader).toBe('2')
    expect(fixture.runCount()).toBe(1)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('keeps the ASCII frame static when reduced motion is enabled', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await setup(page, { ...session, authenticated: false, planEnabled: false, account: undefined })
  await page.goto('/')
  const canvas = page.getByTestId('orbit-canvas')
  const frame = await canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())
  await page.mouse.move(990, 650, { steps: 4 })
  await expect.poll(() => canvas.evaluate(node => (node as HTMLCanvasElement).toDataURL())).toBe(frame)
})
