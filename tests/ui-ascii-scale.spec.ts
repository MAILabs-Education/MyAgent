import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import type { ChatDetail, ChatMessage, RunEvent } from '../src/shared/contracts.js'
import { defaultLayout, type DesktopBridge, type OrbitLayout, type RunRecord } from '../src/shared/desktop.js'

const turns = 200
const question = (turn: number) => `Ход ${turn}. Проверь этот раздел отчёта.`
const history: ChatDetail = {
  id: 'scale-chat', title: 'Проверка длинного диалога', updatedAt: '2026-12-05T13:00:00.000Z', documents: [],
  messages: Array.from({ length: turns }, (_, index): ChatMessage[] => [
    { id: `u-${index}`, role: 'user', text: question(index + 1), tools: [], sources: [] },
    { id: `a-${index}`, role: 'assistant', status: 'completed', tools: [], sources: [],
      text: `Раздел ${index + 1} проверен. **Основные пункты** перечислены в приложении к отчёту.\n\n- Сохраните изменения.\n- Укажите источник и дату проверки.\n\nПосле повторного запуска записи доступны в истории.` },
  ]).flat(),
}

async function openWorkspace(page: Page, layout: OrbitLayout) {
  await page.addInitScript(({ chat, layout }) => {
    const listeners = new Set<(record: RunRecord) => void>()
    const records: RunRecord[] = []
    const runId = 'scale-run'
    function emit(event: RunEvent) {
      const record = { runId, seq: records.length + 1, event }
      records.push(record)
      for (const listener of listeners) listener(record)
    }
    const bridge: Pick<DesktopBridge, 'session' | 'models' | 'listChats' | 'getChat' | 'extensions' | 'layout' |
      'onLayoutChange' | 'startRun' | 'cancelRun' | 'onRunEvent' | 'runEvents'> = {
      session: async () => ({ authenticated: true, planEnabled: true, usageUrl: 'https://chatgpt.com/settings/usage' }),
      models: async () => [{ slug: 'fixture', displayName: 'Тестовая модель' }],
      listChats: async () => [{ id: chat.id, title: chat.title, updatedAt: chat.updatedAt }],
      getChat: async () => structuredClone(chat),
      extensions: async () => ({ skills: [], servers: [] }),
      layout: async () => ({ active: { rev: 0, layout, label: 'Проверка ASCII' }, canUndo: false, canRedo: false }),
      onLayoutChange: () => () => {},
      onRunEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      runEvents: async (_id, after = 0) => records.filter(record => record.seq > after),
      startRun: async (_id, input) => {
        chat.activeRunId = runId
        chat.messages.push({ id: 'question-test', role: 'user', text: input.prompt, tools: [], sources: [] })
        emit({ type: 'run.started', runId })
        emit({ type: 'text.delta', delta: 'Проверяю итоговую версию…' })
        return { runId }
      },
      cancelRun: async () => {
        delete chat.activeRunId
        emit({ type: 'run.finished', status: 'cancelled' })
      },
    }
    Object.defineProperty(window, 'orbitDesktop', { value: bridge })
    window.addEventListener('orbit-fixture-scale-chunk', () => {
      emit({ type: 'text.delta', delta: '\n\nДобавлен следующий раздел проверки.' })
    })
  }, { chat: history, layout })
  await page.goto('/desktop.html')
  await expect(page.getByRole('article')).toHaveCount(turns * 2)
}

async function measureSignal(signal: Locator) {
  return signal.evaluate(async node => {
    const field = node.querySelector('pre')!
    const centered = field.textContent
    const before = window.requestAnimationFrame
    const schedule = before.bind(window)
    const changes: { at: number; afterCallback: number }[] = []
    let callbacks = 0
    let lastCallback = 0
    let lastFrame = centered
    const observer = new MutationObserver(() => {
      const text = field.textContent
      if (text === lastFrame) return
      lastFrame = text
      const at = performance.now()
      changes.push({ at, afterCallback: at - lastCallback })
    })
    const quantile95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1]
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    window.requestAnimationFrame = callback => schedule(time => {
      lastCallback = performance.now()
      callbacks++
      callback(time)
    })
    observer.observe(field, { childList: true, characterData: true, subtree: true })
    try {
      const bounds = node.getBoundingClientRect()
      const began = performance.now()
      const move = (offset: number) => node.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true, pointerType: 'mouse',
        clientX: bounds.left + bounds.width * (.5 + .44 * Math.cos(offset / 120)),
        clientY: bounds.top + bounds.height * (.5 + .39 * Math.sin(offset / 145)),
      }))
      move(0)
      await new Promise<void>(resolve => {
        function walk(now: number) {
          if (now - began >= 1300) { resolve(); return }
          move(now - began)
          schedule(walk)
        }
        schedule(walk)
      })
      const left = performance.now()
      // React derives onPointerLeave from a bubbling pointerout with an outside related target.
      node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }))
      await wait(450)
      const sample = { centerRestored: field.textContent === centered, updates: changes.length, callbacks }
      await wait(300)
      const moving = changes.filter(change => change.at < left)
      return {
        firstUpdateMs: moving[0]?.at - began,
        callbackToDomP95Ms: quantile95(moving.map(change => change.afterCallback)),
        interUpdateP95Ms: quantile95(moving.slice(1).map((change, index) => change.at - moving[index].at)),
        movingUpdates: moving.length,
        updatesPerSecond: moving.length / ((left - began) / 1000),
        lastCallbackAfterLeaveMs: lastCallback - left,
        centerRestored: sample.centerRestored && field.textContent === centered,
        callbacksAtRest: callbacks - sample.callbacks,
        updatesAtRest: changes.length - sample.updates,
      }
    } finally {
      observer.disconnect()
      window.requestAnimationFrame = before
    }
  })
}

test('ASCII centers and stops scheduling while blurred or hidden', async ({ page }) => {
  await openWorkspace(page, { ...defaultLayout, inlineSignal: false,
    bottom: { mode: 'stack', size: 'regular', panels: ['signal'] } })
  const composer = page.getByTestId('harness-composer')
  await composer.getByRole('textbox', { name: 'Запрос агенту' }).fill('Проверь итоговую версию.')
  await composer.getByRole('button', { name: 'Отправить' }).click()
  const signal = page.locator('[data-dock="bottom"] [data-panel="signal"]').getByTestId('harness-signal')
  await expect(signal).toHaveAttribute('data-phase', 'writing')

  const report = await signal.evaluate(async node => {
    const field = node.querySelector('pre')!
    const frame = window.requestAnimationFrame
    const cancel = window.cancelAnimationFrame
    const beforeFocus = Object.getOwnPropertyDescriptor(document, 'hasFocus')
    const beforeVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let focused = true
    let visible: DocumentVisibilityState = 'visible'
    let requests = 0
    let cancellations = 0
    const wait = () => new Promise(resolve => setTimeout(resolve, 120))
    const box = node.getBoundingClientRect()
    function move(fraction: number) {
      node.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse',
        clientX: box.left + box.width * fraction, clientY: box.top + box.height * .25 }))
    }
    function leave() {
      node.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }))
    }
    function focus(next: boolean) {
      focused = next
      window.dispatchEvent(new FocusEvent(next ? 'focus' : 'blur'))
    }
    function visibility(next: DocumentVisibilityState) {
      visible = next
      document.dispatchEvent(new Event('visibilitychange'))
    }
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => focused })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible })
    window.requestAnimationFrame = callback => { requests++; return frame.call(window, callback) }
    window.cancelAnimationFrame = id => { cancellations++; cancel.call(window, id) }
    try {
      focus(true)
      const center = field.textContent
      move(.9)
      await wait()
      const initialMove = field.textContent !== center
      move(.1)
      const beforeBlur = cancellations
      focus(false)
      const whileBlurred = requests
      move(.95)
      leave()
      await wait()
      const blur = { centered: field.textContent === center, requested: requests - whileBlurred, cancelled: cancellations - beforeBlur }

      focus(true)
      move(.78)
      await wait()
      const focusedMove = field.textContent !== center
      move(.12)
      const beforeHidden = cancellations
      visibility('hidden')
      const whileHidden = requests
      move(.98)
      leave()
      await wait()
      const hidden = { centered: field.textContent === center, requested: requests - whileHidden, cancelled: cancellations - beforeHidden }

      const beforeVisible = requests
      visibility('visible')
      await wait()
      const visibleIdle = requests === beforeVisible && field.textContent === center
      move(.84)
      await wait()
      return { initialMove, blur, focusedMove, hidden, visibleIdle, visibleMove: field.textContent !== center }
    } finally {
      window.requestAnimationFrame = frame
      window.cancelAnimationFrame = cancel
      if (beforeFocus) Object.defineProperty(document, 'hasFocus', beforeFocus)
      else Reflect.deleteProperty(document, 'hasFocus')
      if (beforeVisibility) Object.defineProperty(document, 'visibilityState', beforeVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  expect(report).toEqual({ initialMove: true, blur: { centered: true, requested: 0, cancelled: 1 }, focusedMove: true,
    hidden: { centered: true, requested: 0, cancelled: 1 }, visibleIdle: true, visibleMove: true })
  await expect(signal).toHaveAttribute('data-phase', 'writing')
})

test('keeps the reading position through streaming until the user returns to the latest reply', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 640 })
  await openWorkspace(page, defaultLayout)
  const transcript = page.locator('.transcript')
  const composer = page.getByTestId('harness-composer')
  await composer.getByRole('textbox', { name: 'Запрос агенту' }).fill('Сверь итоговый раздел.')
  await composer.getByRole('button', { name: 'Отправить' }).click()
  const response = page.getByTestId('harness-run')
  await expect(response).toContainText('Проверяю итоговую версию')
  const distanceFromEnd = () => transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1)
  const previousPosition = await transcript.evaluate(element => {
    element.scrollTop -= 88
    return element.scrollTop
  })
  const latest = page.getByRole('button', { name: 'К последнему ответу', exact: true })
  await expect(latest).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('orbit-fixture-scale-chunk')))
  await expect(response).toContainText('Добавлен следующий раздел проверки.')
  expect(await transcript.evaluate(element => element.scrollTop)).toBeCloseTo(previousPosition, 0)
  await latest.click()
  await expect(latest).toBeHidden()
  await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1)
  await expect(composer.getByRole('button', { name: 'Остановить', exact: true })).toBeVisible()
})

for (const size of [{ width: 1024, height: 768 }, { width: 1440, height: 900 }]) {
  for (const theme of ['graphite', 'paper'] as const) {
    test(`D02 keeps ASCII and the composer usable with ${turns} turns at ${size.width}px in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize(size)
      await openWorkspace(page, { ...defaultLayout, theme, inlineSignal: false,
        bottom: { mode: 'stack', size: 'regular', panels: ['signal'] } })
      const shell = page.getByTestId('harness-shell')
      const composer = page.getByTestId('harness-composer')
      const prompt = composer.getByRole('textbox', { name: 'Запрос агенту' })
      const transcript = page.locator('.transcript')
      await expect(shell).toHaveAttribute('data-theme', theme)
      await expect(transcript.getByText(question(turns), { exact: true })).toBeInViewport()
      await expect(composer).toBeInViewport({ ratio: 1 })
      await transcript.hover()
      const scrollHeight = await transcript.evaluate(node => node.scrollHeight)
      await page.mouse.wheel(0, -scrollHeight)
      await expect(transcript.getByText(question(1), { exact: true })).toBeInViewport()
      await expect(composer).toBeInViewport({ ratio: 1 })
      await page.mouse.wheel(0, scrollHeight)
      await expect(transcript.getByText(question(turns), { exact: true })).toBeInViewport()
      await expect(composer).toBeInViewport({ ratio: 1 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width)

      await prompt.fill('Проверь итоговую версию.')
      await composer.getByRole('button', { name: 'Отправить' }).click()
      await expect(page.getByTestId('harness-run')).toContainText('Проверяю итоговую версию…')
      const stop = composer.getByRole('button', { name: 'Остановить' })
      await expect(stop).toBeInViewport({ ratio: 1 })
      const signal = page.locator('[data-dock="bottom"] [data-panel="signal"]').getByTestId('harness-signal')
      await expect(signal).toHaveAttribute('data-phase', 'writing')
      const report = { ...size, theme, turns, ...await measureSignal(signal) }
      const result = JSON.stringify(report)
      await testInfo.attach('ascii-timing', { body: result, contentType: 'application/json' })
      if (process.env.ORBIT_ASCII_METRICS) console.log(`D02 ${result}`)
      expect(report.movingUpdates).toBeGreaterThan(2)
      expect(report.firstUpdateMs).toBeLessThan(500)
      expect(report.updatesPerSecond).toBeLessThan(32)
      expect(report.centerRestored).toBe(true)
      expect(report.callbacksAtRest).toBe(0)
      expect(report.updatesAtRest).toBe(0)
      await stop.press('Enter')
      await expect(page.getByTestId('harness-run')).toHaveCount(0)
      await expect(prompt).toBeInViewport({ ratio: 1 })
    })
  }
}
