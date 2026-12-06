import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ChatDetail, ProjectEditDraft, ProjectFolder, RunEvent } from '../src/shared/contracts.js'
import { defaultCanvas, type CanvasDraft } from '../src/shared/canvas.js'
import { defaultLayout, type CanvasBounds, type DesktopBridge, type DesktopRunRequest, type ExtensionState, type LayoutComponentKind, type LayoutDraft, type LayoutWidget, type McpConfig, type McpCredential, type McpInfo, type OrbitLayout, type RunRecord, type SkillImportPreview, type SkillInfo } from '../src/shared/desktop.js'

const arranged: OrbitLayout = {
  ...defaultLayout, ascii: 'terrain', theme: 'phosphor', textSize: 'large', inlineSignal: false,
  left: { mode: 'stack', size: 'narrow', panels: ['sessions'] },
  right: { mode: 'tabs', size: 'regular', panels: ['sources', 'attachments'] },
  bottom: { mode: 'stack', size: 'regular', panels: ['trace', 'signal'] },
}
const chat: ChatDetail = {
  id: 'chat-1', title: 'Чек-лист MyAgent', updatedAt: '2026-12-05T13:00:00.000Z',
  documents: [{ id: 'doc-1', name: 'чек-лист.md' }],
  messages: [
    { id: 'history-1', role: 'user', text: 'Чего не хватает в чек-листе для сдачи?', tools: [], sources: [] },
    {
      id: 'history-2', role: 'assistant', status: 'completed', tools: [],
      text: 'В чек-листе уже есть сборка и демонстрация. Добавьте повторный запуск и проверку восстановления истории. [D1]',
      sources: [{
        type: 'document', id: 'D1', name: 'чек-лист.md', documentId: 'doc-1',
        location: 'строки 6–9', excerpt: 'Собрать приложение, приложить скриншоты интерфейса и записать демонстрацию основных функций.',
      }],
    },
  ],
}
const streaming = 'Запуск продолжается во время предпросмотра…'

type ScriptPacket = { name: string; path: string; digest: string; approved?: boolean }
type OAuthPacket = { action: 'connect'; id: string; clientId?: string } | { action: 'cancel'; id: string }
type ProjectEditPacket = { action: 'apply' | 'discard'; chatId: string; draftId: string }
type SkillFixture = {
  installed: SkillInfo[]
  previews: (SkillImportPreview | null)[]
  script?: { name: string; path: string; source: string; digest: string; replacement?: { source: string; digest: string } }
}

async function openDesktop(page: Page, servers: McpInfo[] = [], skillFixture?: SkillFixture, initialChat = chat,
  projectPicks: (ProjectFolder | null)[] = [], layoutProposals: OrbitLayout[] = [], canvasFixture?: CanvasDraft) {
  const saves: { config: McpConfig; credential?: McpCredential | null }[] = []
  const skillImports: { id: string; names: string[] }[] = []
  const runs: DesktopRunRequest[] = []
  const scriptPackets: ScriptPacket[] = []
  const oauthPackets: OAuthPacket[] = []
  const projectEditPackets: ProjectEditPacket[] = []
  const componentPreviews: LayoutComponentKind[] = []
  let layoutCancels = 0
  await page.exposeFunction('recordMcpSave', (config: McpConfig, credential?: McpCredential | null) => {
    saves.push({ config, credential })
  })
  await page.exposeFunction('recordSkillImport', (id: string, names: string[]) => { skillImports.push({ id, names }) })
  await page.exposeFunction('recordStartRun', (request: DesktopRunRequest) => { runs.push(request) })
  await page.exposeFunction('recordSkillScript', (packet: ScriptPacket) => { scriptPackets.push(packet) })
  await page.exposeFunction('recordMcpOAuth', (packet: OAuthPacket) => { oauthPackets.push(packet) })
  await page.exposeFunction('recordProjectEdit', (packet: ProjectEditPacket) => { projectEditPackets.push(packet) })
  await page.exposeFunction('recordComponentPreview', (kind: LayoutComponentKind) => { componentPreviews.push(kind) })
  await page.exposeFunction('recordLayoutCancel', () => { layoutCancels++ })
  await page.addInitScript(({ chat, initial, arranged, streaming, servers, skillFixture, projectPicks, layoutProposals, canvasFixture, defaultCanvas }) => {
    const listeners = new Set<(record: RunRecord) => void>()
    const records: RunRecord[] = []
    let revision = 0
    let runCount = 0
    let layout = initial
    let draft: LayoutDraft | undefined
    let cancelLayout: (() => void) | undefined
    let finishLateLayout: (() => void) | undefined
    let skills = skillFixture?.installed ?? []
    let skillPreview: SkillImportPreview | null = null
    let activeScript = skillFixture?.script
    let activeOAuth: { id: string; resolve(state: ExtensionState): void; reject(reason: Error): void } | undefined
    let finishOAuthCancellation: (() => void) | undefined
    let extensionReads = 0
    let heldMcpCheck: Promise<void> | undefined
    let finishMcpCheck: (() => void) | undefined
    let finishProjectApply: (() => void) | undefined
    let heldStreamHistory: Promise<void> | undefined
    let releaseStreamHistory: (() => void) | undefined
    let deferStream = false
    const streamTool = { id: 'search-followup', tool: 'documents.search' as const }
    const currentLayout = () => ({ active: { rev: revision, layout, label: 'Вид Orbit' }, canUndo: revision > 0, canRedo: false })

    function emit(runId: string, event: RunEvent) {
      const record = { runId, seq: records.length + 1, event }
      records.push(record)
      for (const listener of listeners) listener(record)
    }

    const bridge: Pick<DesktopBridge, 'session' | 'models' | 'listChats' | 'getChat' | 'startRun' | 'cancelRun' |
      'runEvents' | 'onRunEvent' | 'extensions' | 'layout' | 'onLayoutChange' | 'proposeLayout' | 'previewLayoutComponent' | 'cancelLayoutProposal' | 'applyLayout' | 'changeLayout' | 'saveMcp' |
      'previewSkillImport' | 'applySkillImport' | 'importSkill' | 'readSkillScript' | 'setSkillScript' | 'connectMcpOAuth' | 'cancelMcpOAuth' |
      'chooseProjectFolder' | 'clearProjectFolder' | 'applyProjectEdit' | 'discardProjectEdit'> = {
      session: async () => ({ authenticated: true, planEnabled: true, usageUrl: 'https://chatgpt.com/settings/usage' }),
      models: async () => [{ slug: 'fixture', displayName: 'Тестовая модель' }],
      listChats: async () => [{ id: chat.id, title: chat.title, updatedAt: chat.updatedAt }],
      getChat: async () => {
        await heldStreamHistory
        return structuredClone(chat)
      },
      chooseProjectFolder: async (chatId) => {
        if (chatId !== chat.id) throw new Error('Unexpected chat for folder permission')
        const choice = projectPicks.shift() ?? null
        if (choice) chat.projectFolder = choice
        return choice
      },
      clearProjectFolder: async chatId => {
        if (chatId !== chat.id) throw new Error('Unexpected chat for folder revocation')
        delete chat.projectFolder
      },
      applyProjectEdit: async (chatId, draftId) => {
        const fixture = window as unknown as { recordProjectEdit(packet: ProjectEditPacket): Promise<void> }
        const completion = draftId === 'apply-edit' ? new Promise<void>(resolve => { finishProjectApply = resolve }) : undefined
        await fixture.recordProjectEdit({ action: 'apply', chatId, draftId })
        if (chatId !== chat.id || !chat.projectEdits?.some(edit => edit.id === draftId)) throw new Error('Черновик не найден.')
        if (draftId === 'stale-edit') throw new Error('Файл изменился после подготовки правки. Запросите новый черновик.')
        await completion
        chat.projectEdits = chat.projectEdits.filter(edit => edit.id !== draftId)
      },
      discardProjectEdit: async (chatId, draftId) => {
        const fixture = window as unknown as { recordProjectEdit(packet: ProjectEditPacket): Promise<void> }
        await fixture.recordProjectEdit({ action: 'discard', chatId, draftId })
        if (chatId !== chat.id || !chat.projectEdits?.some(edit => edit.id === draftId)) throw new Error('Черновик не найден.')
        chat.projectEdits = chat.projectEdits.filter(edit => edit.id !== draftId)
      },
      startRun: async (_id, request) => {
        const fixture = window as unknown as { recordStartRun(request: DesktopRunRequest): Promise<void> }
        await fixture.recordStartRun(request)
        const runId = `run-${++runCount}`
        chat.activeRunId = runId
        chat.messages.push({ id: `ask-${runId}`, role: 'user', text: request.prompt, sources: [], tools: [] })
        emit(runId, { type: 'run.started', runId })
        if (!deferStream) {
          emit(runId, { type: 'tool.started', step: { ...streamTool, status: 'running', summary: 'Сверяю пункты чек-листа' } })
          emit(runId, { type: 'text.delta', delta: streaming })
        }
        return { runId }
      },
      cancelRun: async (runId) => {
        if (runId !== chat.activeRunId) throw new Error('Unexpected run ID')
        delete chat.activeRunId
        emit(runId, { type: 'run.finished', status: 'cancelled' })
      },
      runEvents: async (runId, after = 0) => records.filter(record => record.runId === runId && record.seq > after),
      onRunEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      extensions: async () => {
        extensionReads++
        await heldMcpCheck
        return { skills, servers }
      },
      importSkill: async () => {
        skills = [...skills, { name: 'single-fixture', description: 'Скилл из одного файла.', enabled: true }]
        return { skills, servers }
      },
      previewSkillImport: async () => {
        skillPreview = skillFixture?.previews.shift() ?? null
        return skillPreview
      },
      applySkillImport: async (id, names) => {
        if (skillPreview?.id !== id) throw new Error('Unexpected skill preview ID')
        const fixture = window as unknown as { recordSkillImport(id: string, names: string[]): Promise<void> }
        await fixture.recordSkillImport(id, names)
        const selected = skillPreview.candidates.filter(skill => names.includes(skill.name))
        skills = [...skills.filter(skill => !names.includes(skill.name)), ...selected.map(({ name, description }) => ({
          name, description, enabled: true,
          scripts: activeScript?.name === name ? [{ path: activeScript.path, digest: activeScript.digest, approved: false }] : undefined,
        }))]
        return { skills, servers }
      },
      readSkillScript: async (name, path, digest) => {
        const fixture = window as unknown as { recordSkillScript(packet: ScriptPacket): Promise<void> }
        await fixture.recordSkillScript({ name, path, digest })
        if (activeScript?.name !== name || activeScript.path !== path || activeScript.digest !== digest) throw new Error('Версия скрипта изменилась.')
        return activeScript.source
      },
      setSkillScript: async (name, path, digest, approved) => {
        const fixture = window as unknown as { recordSkillScript(packet: ScriptPacket): Promise<void> }
        await fixture.recordSkillScript({ name, path, digest, approved })
        if (activeScript?.name !== name || activeScript.path !== path || activeScript.digest !== digest) throw new Error('Версия скрипта изменилась.')
        const replacement = approved ? activeScript.replacement : undefined
        const nextDigest = replacement?.digest ?? digest
        skills = skills.map(skill => skill.name !== name ? skill : {
          ...skill, scripts: skill.scripts?.map(script => script.path === path
            ? { path, digest: nextDigest, approved: approved && !replacement } : script),
        })
        if (replacement) {
          activeScript = { name, path, ...replacement }
          throw new Error('Версия скрипта изменилась.')
        }
        return { skills, servers }
      },
      saveMcp: async (config, replacement) => {
        const fixture = window as unknown as { recordMcpSave(config: McpConfig, credential?: McpCredential | null): Promise<void> }
        await fixture.recordMcpSave(config, replacement)
        const previous = servers.find(server => server.id === config.id)
        const sameTransport = JSON.stringify(previous?.transport) === JSON.stringify(config.transport)
        const credential = replacement === undefined ? sameTransport ? previous?.credential : undefined : replacement?.type === 'env'
          ? { type: replacement.type, name: replacement.name }
          : replacement ? { type: replacement.type } : undefined
        const next = { ...config, connected: config.enabled && Boolean(credential), credential, tools: [] }
        servers = [...servers.filter(server => server.id !== config.id), next]
        return { skills, servers }
      },
      connectMcpOAuth: (id, clientId) => new Promise<ExtensionState>((resolve, reject) => {
        if (activeOAuth) throw new Error('Already waiting for browser OAuth')
        activeOAuth = { id, resolve, reject }
        const fixture = window as unknown as { recordMcpOAuth(packet: OAuthPacket): Promise<void> }
        void fixture.recordMcpOAuth({ action: 'connect', id, clientId })
      }),
      cancelMcpOAuth: async id => {
        const release = new Promise<void>(resolve => { finishOAuthCancellation = resolve })
        const fixture = window as unknown as { recordMcpOAuth(packet: OAuthPacket): Promise<void> }
        await fixture.recordMcpOAuth({ action: 'cancel', id })
        if (activeOAuth?.id !== id) throw new Error('Unexpected pending OAuth server')
        const pending = activeOAuth
        activeOAuth = undefined
        pending.reject(new Error('Авторизация MCP отменена.'))
        await release
      },
      layout: async () => currentLayout(),
      onLayoutChange: () => () => {},
      proposeLayout: async prompt => {
        if (prompt === 'Долгая расстановка панелей') return new Promise((_resolve, reject) => {
          cancelLayout = () => reject(new Error('Создание черновика отменено.'))
        })
        if (prompt === 'Запоздалая раскладка') return new Promise(resolve => {
          finishLateLayout = () => resolve({ id: 'late-layout', baseRev: revision, layout: arranged, label: 'Запоздалый результат' })
        })
        draft = { id: 'draft-1', baseRev: revision, layout: layoutProposals.shift() ?? arranged, label: 'Новая композиция рабочего стола' }
        return draft
      },
      previewLayoutComponent: async kind => {
        const fixture = window as unknown as { recordComponentPreview(kind: LayoutComponentKind): Promise<void> }
        await fixture.recordComponentPreview(kind)
        if (kind !== 'status') throw new Error('Unsupported fixture component')
        const panel = 'custom:library-status'
        const configured: OrbitLayout = { ...layout, right: { ...layout.right, panels: [...layout.right.panels, panel] },
          customPanels: [{ id: 'library-status', title: 'Статус', root: 'status',
            nodes: [{ id: 'status', kind: 'status', sourceFilter: 'all', children: [] }] }] }
        draft = { id: 'component-draft', baseRev: revision, layout: configured, label: 'Добавить статус' }
        return { draft, panel }
      },
      cancelLayoutProposal: async () => {
        const fixture = window as unknown as { recordLayoutCancel(): Promise<void> }
        await fixture.recordLayoutCancel()
        cancelLayout?.()
        cancelLayout = undefined
      },
      applyLayout: async (id) => {
        if (draft?.id !== id) throw new Error('Unexpected layout draft ID')
        layout = draft.layout
        revision += 1
        return currentLayout()
      },
      changeLayout: async (action) => {
        if (action !== 'undo') throw new Error('Unexpected layout change')
        layout = initial
        revision += 1
        return currentLayout()
      },
    }
    if (canvasFixture) {
      let active = { rev: 0, design: defaultCanvas, canUndo: false, canRedo: false }
      const lifecycle = { mounts: 0, resizes: [] as CanvasBounds[], unmounts: 0 }
      Object.assign(chat, { canvasDrafts: { 'history-2': { id: canvasFixture.id, summary: canvasFixture.summary } } })
      Object.assign(bridge, {
        canvasRead: async () => active,
        canvasPreview: async () => canvasFixture,
        canvasApply: async (id: string) => {
          if (id !== canvasFixture.id) throw new Error('Unknown canvas fixture')
          active = { rev: 1, design: canvasFixture.design, canUndo: true, canRedo: false }
          Object.assign(chat, { canvasDrafts: {} })
          return active
        },
        canvasMount: async () => { lifecycle.mounts++ },
        canvasResize: async (bounds: CanvasBounds) => { lifecycle.resizes.push(bounds) },
        canvasUnmount: async () => { lifecycle.unmounts++ },
      })
      Object.defineProperty(window, 'orbitCanvasLifecycle', { value: lifecycle })
    }
    Object.defineProperty(window, 'orbitDesktop', { value: bridge })
    Object.defineProperty(window, 'orbitFixtureExtensionReads', { get: () => extensionReads })
    window.addEventListener('stage-fixture-mcp-check', event => {
      const { detail } = event as CustomEvent<McpInfo[]>
      heldMcpCheck = new Promise(resolve => {
        finishMcpCheck = () => { servers = detail; resolve() }
      })
    })
    window.addEventListener('finish-fixture-mcp-check', () => {
      finishMcpCheck?.()
      heldMcpCheck = undefined
      finishMcpCheck = undefined
    })
    window.addEventListener('finish-fixture-late-layout', () => { finishLateLayout?.(); finishLateLayout = undefined })
    window.addEventListener('finish-fixture-project-apply', () => { finishProjectApply?.(); finishProjectApply = undefined })
    window.addEventListener('finish-fixture-project-edits', event => {
      const { activeRunId } = chat
      if (!activeRunId) throw new Error('No active run to stage project edits')
      chat.projectEdits = (event as CustomEvent<ProjectEditDraft[]>).detail
      const message = { id: activeRunId, role: 'assistant' as const, text: 'Подготовил правки для просмотра.', status: 'completed' as const, sources: [], tools: [] }
      chat.messages.push(message)
      delete chat.activeRunId
      emit(activeRunId, { type: 'run.finished', status: 'completed', message })
    })
    window.addEventListener('finish-fixture-oauth-cancel', () => {
      finishOAuthCancellation?.()
      finishOAuthCancellation = undefined
    })
    window.addEventListener('finish-fixture-oauth', () => {
      if (!activeOAuth) throw new Error('No browser OAuth pending')
      const { id, resolve } = activeOAuth
      activeOAuth = undefined
      servers = servers.map(server => server.id === id ? {
        ...server, connected: true, credential: { type: 'oauth' }, errorCode: undefined, error: undefined,
      } : server)
      resolve({ skills, servers })
    })
    window.addEventListener('finish-fixture-tool', () => {
      if (!chat.activeRunId) throw new Error('No active run to complete tool')
      emit(chat.activeRunId, {
        type: 'tool.finished', step: { ...streamTool, status: 'completed', summary: 'Чек-лист проверен' },
      })
    })
    window.addEventListener('defer-fixture-deltas', () => { deferStream = true })
    window.addEventListener('start-fixture-tool', () => {
      if (!chat.activeRunId) throw new Error('No active run to start a tool')
      emit(chat.activeRunId, {
        type: 'tool.started', step: { ...streamTool, status: 'running', summary: 'Сверяю пункты чек-листа' },
      })
    })
    window.addEventListener('stream-fixture-text', event => {
      if (!chat.activeRunId) throw new Error('No active run to stream')
      emit(chat.activeRunId, { type: 'text.delta', delta: (event as CustomEvent<string>).detail })
    })
    window.addEventListener('finish-fixture-stream', event => {
      const { activeRunId } = chat
      if (!activeRunId) throw new Error('No active run to finish')
      heldStreamHistory = new Promise(resolve => { releaseStreamHistory = resolve })
      const message = {
        id: activeRunId, role: 'assistant' as const, text: (event as CustomEvent<string>).detail,
        status: 'completed' as const, sources: [],
        tools: [{ ...streamTool, status: 'completed' as const, summary: 'Чек-лист проверен' }],
      }
      chat.messages.push(message)
      delete chat.activeRunId
      emit(activeRunId, { type: 'run.finished', status: 'completed', message })
    })
    window.addEventListener('release-fixture-stream-history', () => releaseStreamHistory?.())
  }, { chat: initialChat, initial: defaultLayout, arranged, streaming, servers, skillFixture, projectPicks, layoutProposals, canvasFixture, defaultCanvas })
  await page.setViewportSize({ width: 1024, height: 768 })
  await page.goto('/desktop.html')
  await expect(page.getByText(initialChat.messages[0].text)).toBeVisible()
  return { saves, skillImports, runs, scriptPackets, oauthPackets, projectEditPackets, componentPreviews, layoutCancelCount: () => layoutCancels }
}

async function openSettingsAction(page: Page, name: string) {
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  await rail.getByRole('button', { name: 'Настройки', exact: true }).click()
  const settings = page.getByRole('region', { name: 'Настройки', exact: true })
  await settings.getByRole('tab', { name, exact: true }).click()
  return settings.getByRole('tabpanel', { name, exact: true })
}

async function captureWorkspace(page: Page, name: string) {
  const destination = process.env.ORBIT_DESKTOP_CAPTURE_DIR
  const original = page.viewportSize()
  if (!destination || !original) return
  await page.mouse.move(10, 10)
  for (const viewport of [{ width: 900, height: 640 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport)
    await page.screenshot({ path: join(destination, `${name}-${viewport.width}.png`) })
  }
  await page.setViewportSize(original)
}

test('opens settings and restores the adjacent chat history without interrupting the active answer or draft', async ({ page }) => {
  const { runs } = await openDesktop(page)
  await page.setViewportSize({ width: 900, height: 640 })
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const right = page.getByRole('complementary', { name: 'Правая панель' })
  const input = page.getByRole('textbox', { name: 'Запрос агенту' })
  const run = page.getByTestId('harness-run')

  const chats = page.getByRole('complementary', { name: 'История чатов', exact: true })
  await expect(chats.getByRole('button', { name: chat.title, exact: true })).toBeVisible()
  await expect(right).toHaveCount(0)
  await expect(rail.getByRole('button', { name: 'Трасса', exact: true })).toHaveCount(0)
  await expect(rail.getByRole('button', { name: 'Источники', exact: true })).toHaveCount(0)
  await input.fill('Сверь план сдачи')
  await input.press('Enter')
  await expect(run).toContainText(streaming)
  await input.fill('Это мой следующий вопрос')
  await rail.getByRole('button', { name: 'Настройки', exact: true }).press('Enter')
  const settings = page.getByRole('region', { name: 'Настройки', exact: true })
  await expect(settings.getByRole('heading', { name: 'Настройки', exact: true })).toBeFocused()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(chats).toBeHidden()
  await expect(right).toHaveCount(0)
  await expect(input).toBeHidden()
  await expect(settings.getByRole('button', { name: 'Остановить', exact: true })).toBeVisible()
  await expect(settings.getByRole('tab', { name: 'ChatGPT', exact: true })).toHaveAttribute('aria-selected', 'true')
  await settings.getByRole('tab', { name: 'ChatGPT', exact: true }).press('ArrowRight')
  const layout = settings.getByRole('tab', { name: 'Оформление', exact: true })
  await expect(layout).toBeFocused()
  await expect(layout).toHaveAttribute('aria-selected', 'true')
  await expect(settings.getByRole('textbox', { name: 'Как изменить интерфейс' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(900)
  await captureWorkspace(page, 'orbit-settings-screen')
  await rail.getByRole('button', { name: 'Чаты', exact: true }).press('Enter')
  await expect(chats.getByRole('button', { name: chat.title, exact: true })).toBeVisible()
  await expect(run).toBeVisible()
  await expect(run).toContainText(streaming)
  await expect(input).toHaveValue('Это мой следующий вопрос')
  await expect(right).toHaveCount(0)
  expect(runs).toHaveLength(1)
  await rail.getByRole('button', { name: 'Настройки', exact: true }).click()
  await settings.getByRole('button', { name: 'Остановить', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Остановить', exact: true })).toHaveCount(0)
  await settings.getByRole('button', { name: 'К диалогу', exact: true }).click()
  await expect(run).toHaveCount(0)
  await expect(input).toHaveValue('Это мой следующий вопрос')
})

test('keeps fixed navigation accessible while previewing and reordering custom shortcuts', async ({ page }) => {
  const projectLayout: OrbitLayout = {
    ...defaultLayout,
    navigation: [
      { title: 'Компоненты', mark: '*', target: 'components' },
      { title: 'Сводка', mark: 's', target: 'custom:summary' },
      { title: 'Проект', mark: 'd', target: 'workspace' },
    ],
    customPanels: [{ id: 'summary', title: 'Сводка', root: 'status',
      nodes: [{ id: 'status', kind: 'status', children: [], sourceFilter: 'all' }] }],
  }
  const { runs } = await openDesktop(page, [], undefined, chat, [], [projectLayout])
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const item = (name: string) => rail.getByRole('button', { name, exact: true })
  const pinnedTop = ['Новый диалог', 'Чаты']
  const defaultOrder = [...pinnedTop, 'Проект', 'Компоненты', 'Настройки']
  const revisedOrder = [...pinnedTop, 'Компоненты', 'Сводка', 'Проект', 'Настройки']
  const ordering = () => rail.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))
  const right = page.getByRole('complementary', { name: 'Правая панель' })
  const input = page.getByRole('textbox', { name: 'Запрос агенту' })
  const appearance = page.getByRole('button', { name: '/layout Изменить интерфейс' })
  const capture = process.env.ORBIT_DESKTOP_CAPTURE_DIR

  await page.setViewportSize({ width: 900, height: 640 })
  await expect(item('Развернуть панель')).toHaveAttribute('aria-expanded', 'false')
  await expect(item('Проект')).toHaveAttribute('title', 'Проект')
  await expect(item('Проект').getByText('Проект', { exact: true })).toBeHidden()
  expect(await ordering()).toEqual([...defaultOrder, 'Развернуть панель'])
  if (capture) {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.screenshot({ path: join(capture, 'orbit-rail-compact-fixture.png') })
    await page.setViewportSize({ width: 900, height: 640 })
  }
  await item('Развернуть панель').press('Enter')
  await expect(item('Свернуть панель')).toBeFocused()
  await expect(item('Свернуть панель')).toHaveAttribute('aria-expanded', 'true')
  await expect(item('Проект').getByText('Проект', { exact: true })).toBeVisible()
  await item('Настройки').press('Enter')
  await expect(page.getByRole('region', { name: 'Настройки', exact: true })).toBeVisible()
  await item('Чаты').press('Enter')
  const chats = page.getByRole('complementary', { name: 'История чатов', exact: true })
  await expect(chats).toBeVisible()
  await chats.getByRole('button', { name: chat.title, exact: true }).press('Enter')
  await expect(right).toHaveCount(0)
  await input.fill('Неотправленный вопрос')
  await appearance.click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('Добавь Сводку и поставь Компоненты выше Проекта')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toBeVisible()
  expect(await ordering()).toEqual([...revisedOrder, 'Свернуть панель'])
  await expect(page.locator('.status-right')).toContainText('REV 0')
  await item('Сводка').press('Enter')
  const summary = page.getByRole('dialog', { name: 'Сводка', exact: true })
  await expect(summary.getByRole('heading', { name: 'Статус' })).toBeVisible()
  await expect(summary).toContainText('Готов к запросу')
  if (capture) {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.screenshot({ path: join(capture, 'orbit-rail-custom-panel-fixture.png') })
    await page.setViewportSize({ width: 900, height: 640 })
  }
  await page.keyboard.press('Escape')
  await expect(summary).toHaveCount(0)
  await expect(right).toHaveCount(0)
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.locator('.status-right')).toContainText('REV 1')
  expect(await ordering()).toEqual([...revisedOrder, 'Свернуть панель'])
  await expect(input).toHaveValue('Неотправленный вопрос')
  await expect(input).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(900)
  if (capture) {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(capture, 'orbit-rail-expanded-fixture.png') })
    await page.setViewportSize({ width: 900, height: 640 })
  }
  await appearance.click()
  await page.getByRole('button', { name: 'Отменить', exact: true }).click()
  await page.getByRole('dialog', { name: 'Оформление' }).getByRole('button', { name: 'Закрыть', exact: true }).click()
  expect(await ordering()).toEqual([...defaultOrder, 'Свернуть панель'])
  await item('Свернуть панель').press('Space')
  await expect(item('Развернуть панель')).toHaveAttribute('aria-expanded', 'false')
  await item('Новый диалог').press('Enter')
  await expect(page.getByRole('heading', { name: 'Новый диалог', exact: true })).toBeVisible()
  expect(runs).toEqual([])
})

test('opens with a light workspace and adds an explicitly requested component at the right', async ({ page }) => {
  const { componentPreviews, runs } = await openDesktop(page)
  const shell = page.getByTestId('harness-shell')
  const right = page.getByRole('complementary', { name: 'Правая панель' })
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const input = page.getByRole('textbox', { name: 'Запрос агенту' })
  await page.setViewportSize({ width: 900, height: 640 })
  await expect(shell).toHaveAttribute('data-theme', 'paper')
  await expect(shell).toHaveCSS('color-scheme', 'light')
  await expect(page.getByRole('complementary', { name: 'Левая панель' })).toHaveCount(0)
  await expect(right).toHaveCount(0)
  await input.fill('Неотправленный вопрос')
  const library = await openSettingsAction(page, 'Библиотека компонентов')
  await expect(library).toBeVisible()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-component-library-fixture.png') })
    await page.setViewportSize({ width: 900, height: 640 })
  }
  const add = library.getByRole('button', { name: 'Добавить справа: Статус' })
  await add.press('Enter')
  const status = right.getByRole('region', { name: 'Статус', exact: true })
  await expect(right.getByRole('tab', { name: 'Статус', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(status).toContainText('Готов к запросу')
  await expect(page.locator('.status-right')).toContainText('REV 0')
  await page.getByRole('button', { name: 'Вернуться', exact: true }).click()
  await expect(right).toHaveCount(0)
  await rail.getByRole('button', { name: 'Компоненты', exact: true }).click()
  await expect(library).toBeVisible()
  await add.click()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(status).toBeVisible()
  await expect(page.locator('.status-right')).toContainText('REV 1')
  await expect(input).toHaveValue('Неотправленный вопрос')
  expect(componentPreviews).toEqual(['status', 'status'])
  expect(runs).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(900)
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-light-components-fixture.png') })
  }
})

test('previews a canvas inside its response and adds a left navigation entry after applying', async ({ page }) => {
  const longChat: ChatDetail = {
    ...chat,
    messages: chat.messages.map(message => message.role === 'assistant'
      ? { ...message, text: `${'Подробности проверки.\n\n'.repeat(22)}${message.text}` } : message),
  }
  await openDesktop(page, [], undefined, longChat, [], [], {
    id: 'preview-1', baseRev: 0,
    summary: 'Добавлена рабочая вкладка. '.repeat(9).trim(),
    design: { ...defaultCanvas, theme: { preset: 'graphite' },
      tabs: [{ id: 'tab-1', title: 'Календарь', html: '<h1>Календарь</h1>', css: '', js: '', stateVersion: 1 }] },
  })
  await page.setViewportSize({ width: 1240, height: 820 })
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const saved = rail.getByRole('button', { name: 'Календарь', exact: true })
  const card = page.locator('.message-assistant .canvas-draft-card')
  const guest = card.getByTestId('canvas-guest-host')
  const apply = card.getByRole('button', { name: 'Применить', exact: true })
  const lifecycle = () => page.evaluate(() => (window as unknown as {
    orbitCanvasLifecycle: { mounts: number; resizes: CanvasBounds[]; unmounts: number }
  }).orbitCanvasLifecycle)
  await card.getByRole('button', { name: 'Посмотреть изменения', exact: true }).click()
  await guest.scrollIntoViewIfNeeded()
  await expect(guest).toBeInViewport({ ratio: 0.6 })
  await expect(apply).toBeEnabled()
  await expect(saved).toHaveCount(0)
  await expect(page.getByTestId('harness-shell')).toHaveAttribute('data-theme', 'paper')

  await card.evaluate(node => node.closest('.transcript')!.scrollTo(0, 0))
  await expect.poll(async () => (await lifecycle()).resizes.at(-1)?.height).toBe(0)
  await guest.scrollIntoViewIfNeeded()
  await expect.poll(async () => (await lifecycle()).resizes.at(-1)?.height ?? 0).toBeGreaterThan(0)
  expect((await lifecycle()).mounts).toBe(1)
  expect((await lifecycle()).unmounts).toBe(0)

  await page.setViewportSize({ width: 980, height: 680 })
  await guest.scrollIntoViewIfNeeded()
  await expect(guest).toBeInViewport({ ratio: 0.4 })
  await expect(page.getByRole('complementary', { name: 'История чатов', exact: true })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Запрос агенту' })).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(980)
  await apply.click()
  await expect(saved).toBeVisible()
  await expect(guest).toHaveCount(0)
  await expect(page.getByTestId('harness-shell')).toHaveAttribute('data-theme', 'graphite')
  await saved.click()
  const screen = page.getByRole('region', { name: 'Календарь', exact: true })
  const savedGuest = screen.getByTestId('canvas-guest-host')
  await expect(savedGuest).toBeInViewport()
  expect(await savedGuest.boundingBox()).toEqual(await screen.boundingBox())
  expect((await screen.boundingBox())?.y).toBe((await page.locator('.workspace').boundingBox())?.y)
  await expect(screen.locator('.canvas-surface-bar')).toHaveCount(0)
  await expect(saved).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('complementary', { name: 'Пользовательские вкладки' })).toHaveCount(0)
  await rail.getByRole('button', { name: 'Чаты', exact: true }).click()
  await expect(screen).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Запрос агенту' })).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Новый диалог', exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Настройки', exact: true })).toBeVisible()
})

test('discloses scheduled MCP reads in the preview and opens the portfolio after applying it', async ({ page }) => {
  const portfolio = { id: 'tab-portfolio', title: 'Радар портфеля', html: '<h1>Портфель</h1>', css: '', js: '',
    stateVersion: 1, dataKind: 'portfolio' as const }
  const { runs } = await openDesktop(page, [], undefined, chat, [], [], {
    id: 'preview-portfolio', baseRev: 0, summary: 'Подготовлен холст портфеля.',
    design: { ...defaultCanvas, tabs: [portfolio] },
    portfolioRefresh: [{ tabId: portfolio.id, serverId: 'portfolio-recording', serverName: 'Тестовый портфель',
      toolName: 'get_portfolio', intervalSeconds: 5, limitPct: 25 }],
  })
  await page.setViewportSize({ width: 1240, height: 820 })
  const card = page.locator('.message-assistant .canvas-draft-card')
  const rail = page.getByRole('navigation', { name: 'Левая навигация' })
  const tab = rail.getByRole('button', { name: portfolio.title, exact: true })
  await card.getByRole('button', { name: 'Посмотреть изменения', exact: true }).click()
  await expect(card).toContainText('Автообновление после применения')
  await expect(card).toContainText('Тестовый портфель · get_portfolio')
  await expect(card).toContainText('Интервал 5 с · уведомление при пересечении лимита 25%')
  await expect(tab).toHaveCount(0)
  await card.getByRole('button', { name: 'Применить', exact: true }).click()
  const surface = page.getByRole('region', { name: portfolio.title, exact: true })
  await expect(surface.getByTestId('canvas-guest-host')).toBeInViewport()
  await expect(tab).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('region', { name: 'Настройки', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'К диалогу', exact: true }).click()
  const composer = page.getByTestId('harness-composer')
  const model = composer.getByRole('combobox', { name: 'Модель', exact: true })
  const send = composer.getByRole('button', { name: 'Отправить' })
  const file = composer.getByRole('button', { name: 'Файл', exact: true })
  await expect(composer.getByRole('combobox')).toHaveCount(1)
  const middleY = async (control: typeof model) => control.evaluate(element => {
    const bounds = element.getBoundingClientRect()
    return bounds.top + bounds.height / 2
  })
  expect(Math.abs(await middleY(file) - await middleY(model))).toBeLessThan(2)
  expect(Math.abs(await middleY(send) - await middleY(model))).toBeLessThan(2)

  await page.setViewportSize({ width: 690, height: 740 })
  await expect(model).toBeInViewport()
  await expect(send).toBeInViewport()
  expect(Math.abs(await middleY(send) - await middleY(model))).toBeLessThan(2)
  const prompt = 'Почему в холсте «Радар портфеля» сработал лимит ALPHA?'
  await composer.getByRole('textbox').fill(prompt)
  await send.click()
  expect(runs).toHaveLength(1)
  expect(runs[0].prompt).toBe(prompt)
  expect(runs[0]).not.toHaveProperty('canvasTabId')
})

test('streams a flat reply and retains the article while history reloads', async ({ page }) => {
  await openDesktop(page, [], undefined, chat, [], [], {
    id: 'preview-1', baseRev: 0, summary: 'Цвет фона',
    design: { ...defaultCanvas, background: { color: '#315453' } },
  })
  await page.getByRole('button', { name: 'Посмотреть изменения', exact: true }).click()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.locator('.conversation > .canvas-background')).toHaveCount(1)
  await expect(page.locator('.message-assistant').first()).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(page.locator('.message-user').first()).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')

  await page.setViewportSize({ width: 1240, height: 820 })
  await page.evaluate(() => window.dispatchEvent(new Event('defer-fixture-deltas')))
  const composer = page.getByTestId('harness-composer')
  await composer.getByRole('textbox').fill('Продолжи проверку')
  await composer.getByRole('button', { name: 'Отправить' }).click()
  const activeReply = page.getByTestId('harness-run')
  const activity = activeReply.getByTestId('reply-activity')
  await expect(activity).toHaveAttribute('data-phase', 'thinking')
  await expect(activeReply.locator('.markdown')).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('start-fixture-tool')))
  await expect(activity).toHaveAttribute('data-phase', 'tool')
  await expect(activity).toContainText('Сверяю пункты чек-листа')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(activity).toHaveAttribute('data-motion', 'paused')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(activity).toHaveAttribute('data-motion', 'still')
  await expect(activity.locator('.reply-activity-glyph').first()).toHaveCSS('animation-name', 'none')
  await activeReply.evaluate(node => node.setAttribute('data-reply-anchor', 'streamed'))
  const first = 'В чек-листе не хватает шага повторного запуска.'
  const second = '\n\n**После перезапуска** проверьте, что предыдущий диалог появился в истории.'
  const complete = `${first}${second} Затем откройте ссылку на источник из сохранённого ответа.`
  await page.evaluate(text => {
    window.dispatchEvent(new Event('finish-fixture-tool'))
    window.dispatchEvent(new CustomEvent('stream-fixture-text', { detail: text }))
  }, first)
  await expect(activity).toHaveAttribute('data-phase', 'writing')
  await expect(activeReply.locator('.markdown')).toHaveText(first)
  const review = process.env.ORBIT_CHAT_REVIEW_DIR
  if (review) await page.screenshot({ path: join(review, 'orbit-chat-stream.png') })
  await page.evaluate(delta => window.dispatchEvent(new CustomEvent('stream-fixture-text', { detail: delta })), second)
  await expect(activeReply.locator('strong')).toHaveText('После перезапуска')
  await page.evaluate(text => window.dispatchEvent(new CustomEvent('finish-fixture-stream', { detail: text })), complete)
  const sameReply = page.locator('[data-reply-anchor="streamed"]')
  await expect(sameReply.locator('strong')).toHaveText('После перезапуска')
  await expect(sameReply.getByTestId('reply-activity')).toHaveCount(0)
  await expect(sameReply.locator('.message-activity')).toContainText('Чек-лист проверен')
  await page.evaluate(() => window.dispatchEvent(new Event('release-fixture-stream-history')))
  await expect(page.getByText(first, { exact: true })).toHaveCount(1)
  await expect(sameReply).toContainText('из сохранённого ответа.')
  await page.setViewportSize({ width: 900, height: 640 })
  await expect(sameReply.locator('.message-activity')).toBeInViewport()
  await expect(composer.getByRole('textbox')).toBeInViewport()
  if (review) {
    await page.screenshot({ path: join(review, 'orbit-chat-complete.png') })
  }
})

test('keeps reactive ASCII and the active conversation available during layout changes', async ({ page }) => {
  await openDesktop(page)

  const signal = page.getByTestId('harness-signal')
  const field = signal.locator('pre')
  await expect(signal).toBeVisible()
  const idleFrame = await field.textContent()
  await signal.hover({ position: { x: 12, y: 8 } })
  await expect.poll(() => field.textContent()).not.toBe(idleFrame)
  await page.mouse.move(10, 10)
  await expect.poll(() => field.textContent()).toBe(idleFrame)
  await signal.hover({ position: { x: 12, y: 8 } })
  await expect.poll(() => field.textContent()).not.toBe(idleFrame)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => field.textContent()).toBe(idleFrame)
  await signal.hover({ position: { x: 33, y: 18 } })
  expect(await field.textContent()).toBe(idleFrame)

  const shell = page.getByTestId('harness-shell')
  const prompt = page.getByRole('textbox', { name: 'Запрос агенту' })
  const run = page.getByTestId('harness-run')
  const stop = page.getByRole('button', { name: 'Остановить' })
  const draft = 'Черновик сохранится после смены вида'
  await prompt.fill('Проверь, что ответ не остановится.')
  await page.getByRole('button', { name: 'Отправить' }).click()
  await expect(run).toContainText(streaming)
  await expect(signal).toBeVisible()
  await expect(signal).toHaveAttribute('data-phase', 'tool')
  const runningFrame = await field.textContent()
  await prompt.fill(draft)
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('Источники справа, журнал и ASCII снизу')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()
  const left = shell.locator('[data-dock="left"]')
  const right = shell.locator('[data-dock="right"]')
  const bottom = shell.locator('[data-dock="bottom"]')
  await expect(shell).toHaveAttribute('data-text-size', 'large')
  await expect(left.locator('[data-panel="sessions"]')).toBeVisible()
  await expect(right.locator('[data-panel="sources"]')).toBeVisible()
  await expect(bottom.locator('[data-panel="trace"]')).toBeVisible()
  await expect(bottom.locator('[data-panel="signal"]').getByTestId('harness-signal')).toBeVisible()
  await expect(shell.getByTestId('harness-signal')).toHaveCount(1)
  const toolMarker = bottom.getByRole('button', { name: 'Показать вызов documents.search' })
  await toolMarker.focus()
  await toolMarker.press('Enter')
  await expect(bottom.getByText('Сверяю пункты чек-листа')).toBeVisible()
  await expect(bottom.locator('summary')).toBeFocused()
  await expect.poll(() => field.textContent()).not.toBe(runningFrame)
  await expect(run).toContainText(streaming)
  await expect(prompt).toHaveValue(draft)
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toHaveCount(0)
  await expect(run).toContainText(streaming)
  await expect(prompt).toHaveValue(draft)
  await expect(stop).toBeInViewport()
  await page.getByRole('button', { name: 'D1', exact: true }).click()
  await expect(right.getByText('строки 6–9')).toBeVisible()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-composition-fixture.png') })
  }
  const toolFrame = await field.textContent()
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-tool')))
  await expect(signal).toHaveAttribute('data-phase', 'writing')
  await expect.poll(() => field.textContent()).not.toBe(toolFrame)
  await right.getByRole('tab', { name: 'Источники', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(right.locator('[data-panel="attachments"]')).toBeVisible()
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click()
  await page.getByRole('button', { name: 'Отменить', exact: true }).click()
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(bottom).toHaveCount(0)
  await expect(run).toContainText(streaming)
  await expect(prompt).toHaveValue(draft)
  await stop.click()
  await expect(run).toHaveCount(0)
  await expect(prompt).toHaveValue(draft)
  await expect(page.getByRole('article').getByText(draft, { exact: true })).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)
})

test('exposes keyboard-accessible ASCII evidence and live run state in the standard layout', async ({ page }) => {
  const [question, answer] = chat.messages
  const text = `${answer.text}\n\nТребования к сдаче описаны в README.`
  const web = { type: 'web' as const, id: 'W1', title: 'Условия MyAgent', url: 'https://orbit.example.test/readme', start: answer.text.length + 2, end: text.length }
  await openDesktop(page, [], undefined, { ...chat, messages: [question, { ...answer, text, sources: [...answer.sources, web] }] })
  await page.setViewportSize({ width: 900, height: 640 })

  await expect(page.getByRole('complementary', { name: 'Правая панель' })).toHaveCount(0)
  const map = page.getByRole('region', { name: 'ASCII-карта' })
  const status = map.getByRole('status')
  const field = map.getByTestId('harness-signal')
  const frame = field.locator('pre')
  const centered = await frame.textContent()
  await field.hover({ position: { x: 16, y: 7 } })
  await expect.poll(() => frame.textContent()).not.toBe(centered)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => frame.textContent()).toBe(centered)
  await captureWorkspace(page, 'orbit-reading')
  const documentNode = map.getByRole('button', { name: 'Открыть источник D1 чек-лист.md' })
  const source = page.getByRole('dialog', { name: 'Источник', exact: true })
  await documentNode.press('Enter')
  await expect(source.getByRole('region', { name: 'чек-лист.md' })).toBeFocused()
  await expect(source.getByText('строки 6–9')).toBeVisible()
  await captureWorkspace(page, 'orbit-context')
  await page.keyboard.press('Escape')
  await expect(documentNode).toHaveAttribute('aria-pressed', 'true')
  await expect(documentNode).toBeFocused()
  const webNode = map.getByRole('button', { name: 'Открыть источник W1 Условия MyAgent' })
  await webNode.press('Enter')
  await expect(source.getByRole('region', { name: 'Условия MyAgent' })).toBeFocused()
  await expect(source.getByRole('button', { name: 'Открыть источник ↗' })).toBeEnabled()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-ascii-inline-fixture.png') })
  }
  await page.keyboard.press('Escape')
  await expect(webNode).toHaveAttribute('aria-pressed', 'true')

  const composer = page.getByTestId('harness-composer')
  await composer.getByRole('textbox').fill('Продолжи проверку')
  await composer.getByRole('button', { name: 'Отправить' }).click()
  await expect(status).toContainText('Работает инструмент')
  await expect(field).toHaveAttribute('data-phase', 'tool')
  const run = page.getByTestId('harness-run')
  await run.getByRole('button', { name: 'Ход работы', exact: true }).click()
  const trace = page.getByRole('dialog', { name: 'Трасса', exact: true })
  await expect(trace.getByRole('heading', { name: 'Текущий ответ', exact: true })).toBeFocused()
  await trace.getByRole('button', { name: 'Показать вызов documents.search' }).click()
  await expect(trace.getByText('Сверяю пункты чек-листа')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(run.getByRole('button', { name: 'Ход работы', exact: true })).toBeFocused()
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-tool')))
  await expect(status).toContainText('Пишу ответ')
  await expect(field).toHaveAttribute('data-phase', 'writing')
  const stop = composer.getByRole('button', { name: 'Остановить' })
  await expect(stop).toBeInViewport()
  await stop.click()
  await expect(status).toContainText('Готов к запросу')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(900)
})

test('links stable ASCII nodes and transcript citations to the same evidence', async ({ page }) => {
  const [question, answer] = chat.messages
  const earlier = { type: 'document' as const, id: 'D1', name: 'ранняя версия.md', documentId: 'earlier', location: 'строки 3–4', excerpt: 'Ранний вариант отчёта.' }
  const additional = [2, 3, 4].map(number => ({ type: 'document' as const, id: `D${number}`, name: `заметка-${number}.md`,
    documentId: `additional-${number}`, location: `строки ${number}–10`, excerpt: `Фрагмент заметки ${number}.` }))
  await openDesktop(page, [], undefined, { ...chat, messages: [question, { ...answer, id: 'earlier-answer', text: 'Предыдущий ответ [D1].', sources: [earlier] },
    { ...answer, text: `${answer.text} Дополнительные материалы [D2] [D3] [D4].`, sources: [...answer.sources, ...additional] }] })

  const evidence = page.getByRole('group', { name: 'Источники на ASCII-карте' })
  await expect(page.getByRole('region', { name: 'ASCII-карта' }).getByRole('button', { name: /D1.*чек-лист\.md/ })).toBeVisible()
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('ASCII и трасса снизу')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()

  const signalPanel = page.locator('[data-dock="bottom"] [data-panel="signal"]')
  const signal = signalPanel.getByTestId('harness-signal')
  const frame = signal.locator('pre')
  await expect(signalPanel.getByRole('group', { name: 'Источники на ASCII-карте' })).toBeVisible()
  await expect(evidence.getByRole('button')).toHaveCount(3)
  const first = evidence.getByRole('button', { name: /D1.*чек-лист\.md/ })
  const base = await frame.textContent()
  const position = await first.boundingBox()
  expect(position).not.toBeNull()
  await signal.hover({ position: { x: 26, y: 12 } })
  await expect.poll(() => frame.textContent()).not.toBe(base)
  expect(await first.boundingBox()).toEqual(position)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => frame.textContent()).toBe(base)
  await signal.hover({ position: { x: 40, y: 17 } })
  expect(await frame.textContent()).toBe(base)

  const sources = page.locator('[data-dock="right"] [data-panel="sources"]')
  await first.press('Enter')
  await expect(sources.getByText('строки 6–9')).toBeVisible()
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await expect(sources.getByRole('region', { name: 'чек-лист.md', exact: true })).toBeFocused()
  await page.getByRole('button', { name: 'D4', exact: true }).click()
  await expect(sources.getByText('Фрагмент заметки 4.', { exact: true })).toBeVisible()
  await expect(evidence.getByRole('button', { name: /D4.*заметка-4\.md/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(first).toHaveAttribute('aria-pressed', 'false')
  await expect(evidence.getByRole('button')).toHaveCount(3)
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-ascii-evidence-fixture.png') })
  }

  await page.getByRole('article').filter({ hasText: 'Предыдущий ответ' }).getByRole('button', { name: 'D1', exact: true }).click()
  await expect(sources.getByText('строки 3–4')).toBeVisible()
  await expect(evidence.getByRole('button', { name: /D1.*ранняя версия\.md/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(evidence.getByRole('button')).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)
})

test('keeps a document citation on the ASCII map when several web citations come first', async ({ page }) => {
  const [question, answer] = chat.messages;
  const web = [1, 2, 3].map(index => ({ type: 'web' as const, id: `W${index}`, title: `Веб ${index}`,
    url: `https://orbit.example.test/${index}`, start: 0, end: 4 }));
  await openDesktop(page, [], undefined, { ...chat, messages: [question, { ...answer, sources: [...web, ...answer.sources] }] });
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click();
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('ASCII и трасса снизу');
  await page.getByRole('button', { name: 'Подготовить черновик' }).click();
  await page.getByRole('button', { name: 'Применить', exact: true }).click();
  const evidence = page.getByRole('group', { name: 'Источники на ASCII-карте' });
  await expect(evidence.getByRole('button')).toHaveCount(3);
  await expect(evidence.getByRole('button', { name: /W1.*Веб 1/ })).toBeVisible();
  await expect(evidence.getByRole('button', { name: /D1.*чек-лист\.md/ })).toBeVisible();
});

test('inspects an older reply and its citations without replacing the active run', async ({ page }) => {
  const [question, latest] = chat.messages
  const shared = { type: 'web' as const, id: 'W1', title: 'Официальный README', url: 'https://orbit.example.test/readme', start: 0, end: 12 }
  const olderSource = { type: 'document' as const, id: 'D1', name: 'ранняя версия.md', documentId: 'earlier', location: 'строки 3–4', excerpt: 'Ранний вариант отчёта.' }
  const prior = { ...latest, id: 'earlier-answer', text: 'Ранний ответ [D1].', sources: [shared, olderSource],
    tools: [{ id: 'earlier-mcp', tool: 'mcp.fixture.echo' as const, status: 'completed' as const, summary: 'Прочитан ранний отчёт через MCP' }] }
  const current = { ...latest, sources: [{ ...shared, end: latest.text.length }, ...latest.sources],
    tools: [{ id: 'latest-web', tool: 'web_search' as const, status: 'completed' as const, summary: 'Проверен новый веб-источник' }] }
  const { runs } = await openDesktop(page, [], undefined, { ...chat, messages: [question, prior,
    { ...question, id: 'next-question', text: 'Проверь требования к сдаче' }, current] })

  const trace = page.getByRole('dialog', { name: 'Трасса', exact: true })
  const map = page.getByRole('region', { name: 'ASCII-карта' })
  const older = page.getByRole('article').filter({ hasText: 'Ранний ответ' })
  await page.getByRole('button', { name: 'Трасса ответа 02', exact: true }).press('Enter')
  await expect(trace.getByRole('button', { name: 'Показать вызов web_search' })).toBeVisible()
  await page.keyboard.press('Escape')
  await older.getByRole('button', { name: '1', exact: true }).press('Enter')
  await expect(page.getByRole('dialog', { name: 'Источник' }).getByRole('region', { name: 'Официальный README' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(map.getByRole('button', { name: 'Открыть источник D1 ранняя версия.md' })).toBeVisible()
  await expect(map.getByRole('button', { name: 'Открыть источник D1 чек-лист.md' })).toHaveCount(0)
  await older.getByRole('button', { name: 'Трасса ответа 01' }).press('Enter')
  await expect(trace.getByRole('heading', { name: 'Ответ 01', exact: true })).toBeFocused()
  await trace.getByRole('button', { name: 'Показать вызов mcp.fixture.echo' }).press('Enter')
  await expect(trace.getByText('Прочитан ранний отчёт через MCP')).toBeVisible()
  await expect(trace.getByRole('button', { name: 'Показать вызов web_search' })).toHaveCount(0)
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-history-trace-fixture.png') })
  }
  await page.keyboard.press('Escape')
  expect(runs).toHaveLength(0)

  const prompt = page.getByRole('textbox', { name: 'Запрос агенту' })
  await prompt.fill('Третий запрос')
  await prompt.press('Enter')
  await expect(page.getByTestId('harness-run')).toContainText(streaming)
  await expect(map.getByTestId('harness-signal')).toHaveAttribute('data-phase', 'tool')
  await prompt.fill('Текст следующего вопроса')
  await older.getByRole('button', { name: 'Трасса ответа 01' }).press('Enter')
  await expect(trace.getByRole('button', { name: 'Показать вызов mcp.fixture.echo' })).toBeVisible()
  await trace.getByRole('button', { name: 'К текущему ответу' }).press('Enter')
  await expect(trace.getByRole('heading', { name: 'Текущий ответ', exact: true })).toBeFocused()
  await expect(trace.getByRole('button', { name: 'Показать вызов documents.search' })).toBeVisible()
  await expect(trace.getByRole('button', { name: 'Показать вызов mcp.fixture.echo' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(prompt).toHaveValue('Текст следующего вопроса')
  await expect(page.getByRole('button', { name: 'Остановить' })).toBeInViewport()
  expect(runs).toHaveLength(1)
})

test('opens a reply trace from the transcript when the layout hides the trace dock', async ({ page }) => {
  const [question, answer] = chat.messages
  const reply = { ...answer, tools: [{ id: 'tool-check', tool: 'documents.search' as const,
    status: 'completed' as const, summary: 'Проверен локальный чек-лист' }] }
  const layout: OrbitLayout = { ...defaultLayout, inlineSignal: false,
    right: { mode: 'stack', size: 'regular', panels: ['sources'] } }
  await openDesktop(page, [], undefined, { ...chat, messages: [question, reply] }, [], [layout])
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('Скрой панель трассы')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  const trigger = page.getByRole('button', { name: 'Трасса ответа 01' })
  await trigger.press('Enter')
  const trace = page.getByRole('dialog', { name: 'Трасса' })
  await expect(trace.getByRole('heading', { name: 'Текущий ответ', exact: true })).toBeFocused()
  await trace.getByRole('button', { name: 'Показать вызов documents.search' }).press('Enter')
  await expect(trace.getByText('Проверен локальный чек-лист')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(trace).toHaveCount(0)
  await expect(trigger).toBeFocused()
})

test('previews a top ASCII dock and preserves the active run beside the other docks', async ({ page }) => {
  const withTop: OrbitLayout = { ...arranged, inlineSignal: true,
    top: { mode: 'stack', size: 'wide', panels: ['signal'] },
    bottom: { mode: 'stack', size: 'wide', panels: ['trace'] },
  }
  const { runs } = await openDesktop(page, [], undefined, chat, [], [withTop])
  await page.setViewportSize({ width: 900, height: 640 })
  const prompt = page.getByRole('textbox', { name: 'Запрос агенту' })
  await prompt.fill('Проверь требования')
  await prompt.press('Enter')
  const run = page.getByTestId('harness-run')
  await expect(run).toContainText(streaming)
  await prompt.fill('Следующий вопрос')
  const launcher = page.getByRole('button', { name: '/layout Изменить интерфейс' })
  await launcher.click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('Карта сверху, источники справа, трасса снизу')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()
  const top = page.getByRole('complementary', { name: 'Верхняя панель' })
  const right = page.getByRole('complementary', { name: 'Правая панель' })
  const bottom = page.getByRole('complementary', { name: 'Нижняя панель' })
  const stop = page.getByRole('button', { name: 'Остановить' })
  await expect(top.getByTestId('harness-signal')).toHaveAttribute('data-phase', 'tool')
  await expect(bottom.getByRole('heading', { name: 'Трасса' })).toBeVisible()
  await expect(top.getByRole('button', { name: /D1.*чек-лист\.md/ })).toBeInViewport()
  expect((await top.boundingBox())!.y).toBeLessThan((await right.boundingBox())!.y)
  await expect(stop).toBeInViewport()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(top).toBeVisible()
  await top.getByRole('button', { name: /D1.*чек-лист\.md/ }).press('Enter')
  await expect(right.getByRole('region', { name: 'чек-лист.md' })).toBeFocused()
  await launcher.click()
  await page.getByRole('button', { name: 'Отменить', exact: true }).click()
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(top).toHaveCount(0)
  await expect(prompt).toHaveValue('Следующий вопрос')
  await expect(run).toContainText(streaming)
  expect(runs).toHaveLength(1)
  await stop.click()
  await expect(run).toHaveCount(0)
})

test('routes a composer layout command to review without sending chat or changing the active revision', async ({ page }) => {
  const { runs } = await openDesktop(page)
  const prompt = page.getByRole('textbox', { name: 'Запрос агенту' })
  const description = 'Карта сверху и янтарная тема'
  const command = `/layout ${description}`
  const editor = page.getByRole('dialog', { name: 'Оформление' })
  const editorPrompt = editor.getByRole('textbox', { name: 'Как изменить интерфейс' })
  await prompt.fill(command)
  await prompt.press('Enter')
  await expect(editorPrompt).toHaveValue(description)
  await editor.getByRole('button', { name: 'Закрыть' }).click()
  await expect(prompt).toHaveValue(command)
  await prompt.press('Enter')
  await editor.getByRole('button', { name: 'Подготовить черновик' }).click()
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toBeVisible()
  await expect(prompt).toHaveValue('')
  expect(runs).toHaveLength(0)
  await expect(page.locator('.status-right')).toContainText('REV 0')
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.locator('.status-right')).toContainText('REV 1')
})

test('previews custom ASCII artwork, tilts it without moving sources, and restores the original artwork', async ({ page }) => {
  const art = { title: 'Радиотелескоп', lines: [
    '                           .',
    '                      .   ( )',
    '        .-._         /     |',
    '          `-._`-._  /    <(*)>',
    '              `-._`o----===)))',
    '                  /|         .',
    '                 / |',
    '           _____/_ |',
    '          |__|____||___',
  ] }
  const custom: OrbitLayout = { ...defaultLayout, signalArt: art, theme: 'phosphor',
    top: { mode: 'stack', size: 'wide', panels: ['signal'] },
  }
  await openDesktop(page, [], undefined, chat, [], [custom])
  await page.setViewportSize({ width: 900, height: 640 })
  const prompt = page.getByRole('textbox', { name: 'Запрос агенту' })
  const map = page.getByRole('region', { name: 'ASCII-карта' })
  const stop = page.getByRole('button', { name: 'Остановить' })
  await prompt.fill('Проверь чек-лист')
  await prompt.press('Enter')
  await expect(page.getByTestId('harness-run')).toContainText(streaming)
  await prompt.fill('Следующий вопрос сохранится')
  const editor = page.getByRole('button', { name: '/layout Изменить интерфейс' })
  await editor.click()
  await page.getByRole('textbox', { name: 'Как изменить интерфейс' }).fill('Нарисуй радиотелескоп ASCII и поставь сверху')
  await page.getByRole('button', { name: 'Подготовить черновик' }).click()

  const top = page.getByRole('complementary', { name: 'Верхняя панель' })
  const signal = top.getByTestId('harness-signal')
  const frame = signal.locator('pre')
  const node = top.getByRole('button', { name: 'Открыть источник D1 чек-лист.md' })
  await expect(signal).toHaveAttribute('data-art', art.title)
  await expect(signal).toHaveAttribute('data-phase', 'tool')
  await expect(map.getByText(art.title, { exact: true })).toBeVisible()
  expect(await frame.textContent()).toBe(art.lines.join('\n'))
  expect(await frame.locator('*').count()).toBe(0)
  const center = () => frame.evaluate(element => getComputedStyle(element).transform)
  const atRest = await center()
  const position = await node.boundingBox()
  await signal.hover({ position: { x: 16, y: 8 } })
  await expect.poll(center).not.toBe(atRest)
  expect(await node.boundingBox()).toEqual(position)
  expect(await frame.textContent()).toBe(art.lines.join('\n'))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(center).toBe(atRest)
  await signal.hover({ position: { x: 80, y: 24 } })
  expect(await center()).toBe(atRest)
  await node.press('Enter')
  await expect(page.getByRole('dialog', { name: 'Источник' }).getByRole('region', { name: 'чек-лист.md' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.status-right')).toContainText('REV 0')
  await expect(stop).toBeInViewport()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.locator('.status-right')).toContainText('REV 1')
  await expect(signal).toHaveAttribute('data-art', art.title)
  await expect(prompt).toHaveValue('Следующий вопрос сохранится')
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-artwork-fixture.png') })
  }
  await editor.click()
  await page.getByRole('button', { name: 'Отменить', exact: true }).click()
  await page.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(top).toHaveCount(0)
  await expect(map.getByText(art.title, { exact: true })).toHaveCount(0)
  await expect(stop).toBeInViewport()
  await expect(prompt).toHaveValue('Следующий вопрос сохранится')
})

test('previews and applies nested live widgets with source filtering and ASCII settings', async ({ page }) => {
  const widget = (id: string, kind: LayoutWidget['kind'], children: string[] = [], sourceFilter: LayoutWidget['sourceFilter'] = 'all'): LayoutWidget =>
    ({ id, kind, children, sourceFilter })
  const v3: OrbitLayout = {
    ...defaultLayout, inlineSignal: false, signalMotion: 'subtle', signalGlyphs: 'terminal', theme: 'phosphor',
    bottom: { mode: 'tabs', size: 'wide', panels: ['custom:brief', 'trace'] },
    right: { mode: 'tabs', size: 'regular', panels: ['sources', 'extensions'] },
    customPanels: [{ id: 'brief', title: 'Сводка проверки Orbit', root: 'root', nodes: [
      widget('root', 'column', ['summary', 'details']), widget('summary', 'row', ['status', 'folder']),
      widget('details', 'row', ['web', 'files', 'art']), widget('status', 'status'), widget('folder', 'workspace'),
      widget('web', 'sources', [], 'web'), widget('files', 'attachments'), widget('art', 'signal'),
    ] }],
  }
  const still: OrbitLayout = { ...v3, signalMotion: 'still', signalGlyphs: 'sparse',
    right: { mode: 'tabs', size: 'regular', panels: ['extensions'] } }
  const [question, answer] = chat.messages
  await openDesktop(page, [], undefined, { ...chat, projectFolder: { name: 'Release notes' }, messages: [question, {
    ...answer, sources: [...answer.sources, { type: 'web', id: 'W1', title: 'Инструкция релиза', url: 'https://orbit.example.test/release', start: 0, end: 42 }],
  }] }, [], [v3, still])
  const composer = page.getByTestId('harness-composer')
  const prompt = composer.getByRole('textbox', { name: 'Запрос агенту' })
  await prompt.fill('Проверь выпуск')
  await prompt.press('Enter')
  const run = page.getByTestId('harness-run')
  await expect(run).toContainText(streaming)
  await prompt.fill('Черновик для продолжения')

  const edit = page.getByRole('button', { name: '/layout Изменить интерфейс' })
  const configuration = page.getByRole('textbox', { name: 'Как изменить интерфейс' })
  const propose = page.getByRole('button', { name: 'Подготовить черновик' })
  await edit.click()
  await configuration.fill('Собери сводку из виджетов и веб-источников')
  await propose.click()
  const bottom = page.locator('[data-dock="bottom"]')
  const custom = bottom.locator('[data-panel="custom:brief"]')
  await expect(bottom.getByRole('tab', { name: 'Сводка проверки Orbit' })).toHaveAttribute('aria-selected', 'true')
  await expect(custom.locator('[data-widget-kind="column"] > [data-widget-kind="row"]')).toHaveCount(2)
  await expect(custom.locator('[data-widget-kind="status"]')).toContainText('Работает инструмент')
  await expect(custom.locator('[data-widget-kind="workspace"]')).toContainText('Release notes')
  await expect(custom.locator('[data-widget-kind="attachments"]')).toContainText('чек-лист.md')
  const sources = custom.locator('[data-widget-kind="sources"][data-source-filter="web"]')
  const webLink = sources.getByRole('button', { name: 'Инструкция релиза' })
  await expect(webLink).toBeVisible()
  await expect(sources.getByRole('button', { name: 'чек-лист.md' })).toHaveCount(0)
  await webLink.press('Enter')
  await expect(page.locator('[data-panel="sources"]').getByRole('button', { name: 'Открыть источник ↗' })).toBeVisible()
  const signal = custom.getByTestId('harness-signal')
  const field = signal.locator('pre')
  const terminalFrame = await field.textContent()
  expect(terminalFrame).toContain('0')
  await signal.hover({ position: { x: 10, y: 8 } })
  await expect.poll(() => field.textContent()).not.toBe(terminalFrame)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => field.textContent()).toBe(terminalFrame)
  await signal.hover({ position: { x: 30, y: 10 } })
  expect(await field.textContent()).toBe(terminalFrame)
  await expect(run).toContainText(streaming)
  await expect(prompt).toHaveValue('Черновик для продолжения')
  await expect(composer.getByRole('button', { name: 'Остановить' })).toBeInViewport()
  await page.getByRole('button', { name: 'Применить', exact: true }).click()
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toHaveCount(0)
  await expect(custom).toBeVisible()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.mouse.move(10, 10)
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-layout-widgets-fixture.png') })
  }

  await edit.click()
  await configuration.fill('Размести ту же панель с неподвижным ASCII')
  await propose.click()
  await expect(signal).toHaveAttribute('data-motion', 'still')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const sparseFrame = await field.textContent()
  expect(sparseFrame!.replaceAll(/\s/gu, '').length).toBeLessThan(terminalFrame!.replaceAll(/\s/gu, '').length)
  await signal.hover({ position: { x: 12, y: 11 } })
  await expect(field).toHaveText(sparseFrame!)
  await page.setViewportSize({ width: 900, height: 640 })
  await expect(custom).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(900)
  await webLink.click()
  await expect(page.getByRole('dialog', { name: 'Источник' }).getByText('Инструкция релиза')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(prompt).toHaveValue('Черновик для продолжения')
  await expect(run).toContainText(streaming)
})

test('cancels a layout generation request without clearing the prompt or raising an error', async ({ page }) => {
  const { layoutCancelCount } = await openDesktop(page)
  await page.getByRole('button', { name: '/layout Изменить интерфейс' }).click()
  const editor = page.getByRole('dialog', { name: 'Оформление' })
  const prompt = editor.getByRole('textbox', { name: 'Как изменить интерфейс' })
  await prompt.fill('Долгая расстановка панелей')
  await editor.getByRole('button', { name: 'Подготовить черновик' }).click()
  await editor.getByRole('button', { name: 'Отменить создание черновика' }).click()
  await expect(editor.getByRole('button', { name: 'Подготовить черновик' })).toBeEnabled()
  await expect(prompt).toHaveValue('Долгая расстановка панелей')
  await expect(editor.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toHaveCount(0)
  expect(layoutCancelCount()).toBe(1)

  await prompt.fill('Запоздалая раскладка')
  await editor.getByRole('button', { name: 'Подготовить черновик' }).click()
  await expect(editor.getByRole('button', { name: 'Отменить создание черновика' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(editor).toHaveCount(0)
  await expect.poll(layoutCancelCount).toBe(2)
  await page.getByTestId('desktop-connection').click()
  const account = page.getByRole('dialog', { name: 'Подключение' })
  await expect(account).toBeVisible()
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('finish-fixture-late-layout'))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await expect(account).toBeVisible()
  await expect(page.getByText('[ПРОСМОТР]', { exact: true })).toHaveCount(0)
  expect(layoutCancelCount()).toBe(2)
})

test('stops automatic startup requests when Keychain access is denied', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: string[] = []
    Object.defineProperty(window, 'orbitBootstrapCalls', { value: calls })
    Object.defineProperty(window, 'orbitDesktop', { value: {
      session: async () => { calls.push('session'); throw new Error('Проверьте доступ Orbit к связке ключей.') },
      layout: async () => { calls.push('layout'); throw new Error('Keychain is locked') },
      extensions: async () => { calls.push('extensions'); throw new Error('Keychain is locked') },
      onRunEvent: () => () => {},
      onLayoutChange: () => () => {},
    } })
  })
  await page.goto('/desktop.html')
  await expect(page.getByRole('alert')).toContainText('Проверьте доступ Orbit к связке ключей.')
  expect(await page.evaluate(() => Reflect.get(window, 'orbitBootstrapCalls'))).toEqual(['session'])
})

test('grants and clears a chat folder and preserves it when selection is cancelled', async ({ page }) => {
  await openDesktop(page, [], undefined, chat, [{ name: 'Release notes' }, null])
  const composer = page.getByTestId('harness-composer')
  const folder = composer.getByTestId('project-folder')
  const open = composer.getByRole('button', { name: 'Рабочая папка', exact: true })
  const panel = page.getByRole('dialog', { name: 'Рабочая папка', exact: true })
  const choose = panel.getByRole('button', { name: 'Выбрать папку', exact: true })
  await open.click()
  await expect(panel).toContainText('передавать найденные фрагменты модели')
  await expect(folder).toHaveCount(0)
  await choose.click()
  await expect(folder).toContainText('Release notes')
  await open.click()
  await choose.click()
  await expect(panel).toHaveCount(0)
  await expect(folder).toContainText('Release notes')
  const clear = folder.getByRole('button', { name: 'Отключить рабочую папку' })
  await composer.getByRole('textbox').fill('Проверь файлы')
  await composer.getByRole('textbox').press('Enter')
  await expect(open).toBeDisabled()
  await expect(clear).toBeDisabled()
  await composer.getByRole('button', { name: 'Остановить' }).click()
  await clear.click()
  await expect(folder).toHaveCount(0)
})

test('reviews and explicitly applies or discards independent project edits', async ({ page }) => {
  const { projectEditPackets } = await openDesktop(page, [], undefined, { ...chat, projectFolder: { name: 'Release notes' } })
  const edits: ProjectEditDraft[] = [{
    id: 'apply-edit', path: 'release/handbook.md', before: '## Сдача\nПроверить сборку.',
    after: '## Сдача\nПроверить сборку.\n<strong data-edit-fixture>Добавить проверку перезапуска.</strong>', startLine: 8,
  }, {
    id: 'new-edit', path: 'release/next.md', before: null, after: 'Проверить сборку нового релиза.', startLine: 1,
  }, {
    id: 'stale-edit', path: 'release/archive.md', before: 'К началу\n' + 'x'.repeat(11_972) + '\nК концу',
    after: 'Обновлённый архив.', startLine: 42,
  }]
  const composer = page.getByTestId('harness-composer')
  const open = composer.getByTestId('project-edits-trigger')
  await expect(open).toHaveCount(0)
  await composer.getByRole('textbox').fill('Подготовь правки')
  await composer.getByRole('textbox').press('Enter')
  await expect(composer.getByRole('button', { name: 'Остановить' })).toBeVisible()
  await page.evaluate(drafts => window.dispatchEvent(new CustomEvent('finish-fixture-project-edits', { detail: drafts })), edits)
  await expect(open).toHaveAccessibleName('Правки проекта (3)')
  await open.press('Enter')

  const panel = page.getByRole('dialog', { name: 'Правки проекта', exact: true })
  const apply = panel.getByRole('button', { name: 'Применить', exact: true })
  const discard = panel.getByRole('button', { name: 'Отклонить правку', exact: true })
  await expect(panel.getByRole('heading', { name: 'release/handbook.md', exact: true })).toBeVisible()
  await expect(panel.getByText('Начало фрагмента · строка 8', { exact: true })).toBeVisible()
  await expect(panel.getByRole('region', { name: 'Исходный текст', exact: true })).toHaveText(edits[0].before!)
  await expect(panel.getByRole('region', { name: 'Новый текст', exact: true })).toHaveText(edits[0].after)
  await expect(panel.locator('[data-edit-fixture]')).toHaveCount(0)
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-project-edit-fixture.png') })
  }
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await expect(open).toBeFocused()
  await expect(open).toHaveAccessibleName('Правки проекта (3)')
  expect(projectEditPackets).toEqual([])

  await open.press('Enter')
  await expect(panel.getByRole('heading', { name: 'release/handbook.md', exact: true })).toBeFocused()
  await apply.press('Enter')
  await expect(apply).toBeDisabled()
  await expect.poll(() => projectEditPackets).toEqual([{ action: 'apply', chatId: chat.id, draftId: 'apply-edit' }])
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-project-apply')))
  await expect(panel.getByRole('button', { name: 'Просмотреть правку release/handbook.md', exact: true })).toHaveCount(0)
  await expect(panel.getByRole('heading', { name: 'release/next.md', exact: true })).toBeFocused()
  await expect(panel.getByText('Файл будет создан.', { exact: true })).toBeVisible()
  await discard.press('Enter')
  await expect(panel.getByRole('heading', { name: 'release/archive.md', exact: true })).toBeFocused()
  await expect(panel.getByRole('region', { name: 'Исходный текст', exact: true })).toHaveText(edits[2].before!)
  await apply.press('Enter')
  await expect(panel.getByRole('alert')).toContainText('Файл изменился после подготовки правки.')
  await expect(panel.getByRole('heading', { name: 'release/archive.md', exact: true })).toBeVisible()
  expect(projectEditPackets).toEqual([
    { action: 'apply', chatId: chat.id, draftId: 'apply-edit' },
    { action: 'discard', chatId: chat.id, draftId: 'new-edit' },
    { action: 'apply', chatId: chat.id, draftId: 'stale-edit' },
  ])

  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 480, height: 768 })
  await expect(open).toBeInViewport({ ratio: 1 })
  await open.click()
  await expect(panel).toBeInViewport({ ratio: 1 })
  await expect(apply).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(480)
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-project-edit-narrow-fixture.png') })
  }
  await discard.click()
  await expect(panel.getByText('Все правки рассмотрены.', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(open).toHaveCount(0)
})

test('refreshes MCP connection status and tools once per check', async ({ page }) => {
  const connected: McpInfo = {
    id: 'mcp-echo', name: 'Локальные заметки', enabled: true, connected: true,
    transport: { type: 'stdio', command: 'note-fixture', args: [] },
    tools: [{ name: 'read_notes', enabled: true }],
  }
  await openDesktop(page, [connected])
  const panel = await openSettingsAction(page, 'MCP-серверы')
  const check = panel.getByRole('button', { name: 'Проверить подключения', exact: true })
  const reads = () => page.evaluate(() => Reflect.get(window, 'orbitFixtureExtensionReads'))
  await expect(panel.getByRole('checkbox', { name: 'Подключён', exact: true })).toBeChecked()
  await expect(panel.getByText('read_notes', { exact: true })).toBeVisible()
  expect(await reads()).toBe(1)

  const offline = { ...connected, connected: false, error: 'Нет соединения с MCP.', tools: [] }
  await page.evaluate(server => window.dispatchEvent(new CustomEvent('stage-fixture-mcp-check', { detail: [server] })), offline)
  await check.click()
  await expect(check).toBeDisabled()
  await expect(panel.getByText('Проверяю подключения…', { exact: true })).toBeVisible()
  await check.evaluate(button => (button as HTMLButtonElement).click())
  expect(await reads()).toBe(2)
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-mcp-check')))
  await expect(check).toBeEnabled()
  await expect(panel.getByText('Нет соединения с MCP.', { exact: true })).toBeVisible()
  await expect(panel.getByText('read_notes', { exact: true })).toHaveCount(0)

  const recovered = { ...connected, tools: [{ name: 'summarize_notes', enabled: false }] }
  await page.evaluate(server => window.dispatchEvent(new CustomEvent('stage-fixture-mcp-check', { detail: [server] })), recovered)
  await check.click()
  await expect(check).toBeDisabled()
  await expect.poll(reads).toBe(3)
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-mcp-check')))
  await expect(check).toBeEnabled()
  await expect(panel.getByRole('checkbox', { name: 'Подключён', exact: true })).toBeChecked()
  await expect(panel.getByRole('checkbox', { name: 'summarize_notes', exact: true })).not.toBeChecked()
  await expect(panel.getByText('Нет соединения с MCP.', { exact: true })).toHaveCount(0)
  expect(await reads()).toBe(3)
})

test('explains local MCP permissions and requires enabling a new stdio connection', async ({ page }) => {
  await openDesktop(page)
  const panel = await openSettingsAction(page, 'MCP-серверы')
  await panel.getByRole('button', { name: '+ Подключить MCP' }).click()
  const enable = panel.getByRole('checkbox', { name: 'Включить подключение' })
  await expect(enable).not.toBeChecked()
  await expect(enable).toHaveAccessibleDescription('При включении Orbit запускает команду с правами вашего пользователя macOS.')
  await expect(panel.getByRole('button', { name: 'Сохранить', exact: true })).toBeVisible()
  await enable.check()
  await expect(panel.getByRole('button', { name: 'Сохранить и запустить' })).toBeVisible()
})

test('previews folder skills, makes updates opt-in, and imports just the checked packages', async ({ page }) => {
  const candidates = [
    { name: 'checklist-review', description: 'Сверяет рабочий чек-лист с требованиями сдачи.', installed: false, references: 2, hasScripts: true },
    { name: 'source-notes', description: 'Собирает краткие заметки по источникам.', installed: false, references: 0, hasScripts: false },
    { name: 'draft-summary', description: 'Новая версия шаблона резюме.', installed: true, references: 1, hasScripts: false },
  ]
  const { skillImports } = await openDesktop(page, [], {
    installed: [{ name: 'draft-summary', description: 'Текущая версия шаблона резюме.', enabled: true }],
    previews: [null, { id: 'preview-discarded', candidates, skipped: 3, limited: true }, { id: 'preview-confirmed', candidates, skipped: 3, limited: true }],
  })
  const panel = await openSettingsAction(page, 'Скиллы')
  const chooser = panel.getByRole('button', { name: 'Выбрать папку' })
  await chooser.press('Enter')
  await expect(chooser).toBeFocused()
  await expect(panel.getByRole('heading', { name: 'Скиллы в папке' })).toHaveCount(0)
  await chooser.press('Enter')
  const heading = panel.getByRole('heading', { name: 'Скиллы в папке' })
  await expect(heading).toBeFocused()
  await expect(panel.getByRole('checkbox', { name: 'checklist-review' })).toBeChecked()
  await expect(panel.getByRole('checkbox', { name: 'draft-summary' })).not.toBeChecked()
  await expect(panel.getByText('Обновление', { exact: true })).toBeVisible()
  await expect(panel.getByText('Справочные файлы · 2', { exact: true })).toBeVisible()
  await expect(panel.getByText('Неподдерживаемые скрипты остаются в папке.', { exact: true })).toBeVisible()
  await expect(panel.getByText('Пропущено · 3', { exact: true })).toBeVisible()
  await expect(panel.getByText('Достигнут лимит', { exact: false })).toBeVisible()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-skills-import-fixture.png') })
  }
  await panel.getByRole('button', { name: 'Отменить импорт' }).press('Enter')
  await expect(chooser).toBeFocused()
  expect(skillImports).toEqual([])

  await chooser.press('Enter')
  await panel.getByRole('checkbox', { name: 'source-notes' }).press('Space')
  await panel.getByRole('button', { name: 'Импортировать (1)', exact: true }).press('Enter')
  await expect(heading).toHaveCount(0)
  const installed = panel.locator('.settings-item').filter({ has: page.getByRole('heading', { name: 'checklist-review', exact: true }) })
  await expect(installed.getByRole('checkbox', { name: 'Включить скилл' })).toBeChecked()
  await expect(panel.getByText('Текущая версия шаблона резюме.', { exact: true })).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'source-notes', exact: true })).toHaveCount(0)
  expect(skillImports).toEqual([{ id: 'preview-confirmed', names: ['checklist-review'] }])
})

test('shows an empty folder result and retains single-file skill import', async ({ page }) => {
  const { skillImports } = await openDesktop(page, [], {
    installed: [], previews: [{ id: 'preview-empty', candidates: [], skipped: 4, limited: true }],
  })
  const panel = await openSettingsAction(page, 'Скиллы')
  await panel.getByRole('button', { name: 'Выбрать папку' }).click()
  await expect(panel.getByText('В папке нет скиллов, доступных для импорта.', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Импортировать (0)', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: 'Отменить импорт' }).click()
  await panel.getByRole('button', { name: 'Импортировать SKILL.md' }).click()
  await expect(panel.getByRole('heading', { name: 'single-fixture' })).toBeVisible()
  expect(skillImports).toEqual([])
})

test('requires source inspection and authorizes only the inspected skill script snapshot', async ({ page }) => {
  const name = 'count-notes'
  const path = 'scripts/count.mjs'
  const source = [
    'export default function countNotes(input) {',
    '  const label = "<strong data-orbit-preview-fixture>Заметки</strong>";',
    '  return { count: input.items.length, label };',
    '}',
  ].join('\n')
  const digest = createHash('sha256').update(source).digest('hex')
  const updatedSource = 'export default input => ({ count: input.items.length });'
  const updatedDigest = createHash('sha256').update(updatedSource).digest('hex')
  const { scriptPackets } = await openDesktop(page, [], {
    installed: [],
    previews: [{ id: 'preview-helpers', skipped: 0, limited: false, candidates: [
      { name, description: 'Считает заметки по списку.', installed: false, references: 1, hasScripts: true, runnableScripts: 1 },
    ] }],
    script: { name, path, source, digest, replacement: { source: updatedSource, digest: updatedDigest } },
  })
  const panel = await openSettingsAction(page, 'Скиллы')
  await panel.getByRole('button', { name: 'Выбрать папку' }).click()
  await expect(panel.getByText('JS-помощники · 1', { exact: true })).toBeVisible()
  await panel.getByRole('button', { name: 'Импортировать (1)', exact: true }).click()
  await expect(panel.getByText('Запуск запрещён', { exact: true })).toBeVisible()
  const approve = panel.getByRole('button', { name: 'Разрешить запуск', exact: true })
  await expect(approve).toHaveCount(0)
  expect(scriptPackets).toEqual([])

  const inspect = panel.getByRole('button', { name: `Посмотреть исходник ${path}` })
  await inspect.click()
  const code = panel.locator('pre code')
  await expect(code).toHaveText(source)
  await expect(panel.locator('[data-orbit-preview-fixture]')).toHaveCount(0)
  await expect(panel.getByText(digest, { exact: true })).toBeVisible()
  expect(scriptPackets).toEqual([{ name, path, digest }])
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-skills-script-fixture.png') })
  }
  await approve.click()
  await expect(panel.getByRole('alert')).toContainText('Версия скрипта изменилась.')
  await expect(approve).toHaveCount(0)
  expect(scriptPackets.at(-1)).toEqual({ name, path, digest, approved: true })

  await panel.getByRole('button', { name: 'К списку скиллов' }).click()
  await expect(inspect).toBeFocused()
  await expect(panel.getByText('Запуск запрещён', { exact: true })).toBeVisible()
  await inspect.press('Enter')
  await expect(code).toHaveText(updatedSource)
  await expect(panel.getByText(updatedDigest, { exact: true })).toBeVisible()
  await approve.click()
  await expect(panel.getByText('Запуск разрешён', { exact: true })).toBeVisible()
  expect(scriptPackets.at(-1)).toEqual({ name, path, digest: updatedDigest, approved: true })
  await panel.getByRole('button', { name: `Отозвать разрешение ${path}` }).click()
  await expect(panel.getByText('Запуск запрещён', { exact: true })).toBeVisible()
  expect(scriptPackets.at(-1)).toEqual({ name, path, digest: updatedDigest, approved: false })
})

test('selects skills from dollar suggestions and sends inline skill commands with clean prompts', async ({ page }) => {
  const { runs } = await openDesktop(page, [], {
    installed: [{ name: 'summarize-notes', description: 'Подводит итог по заметкам.', enabled: true }], previews: [],
  })
  const composer = page.getByTestId('harness-composer')
  const prompt = composer.getByRole('textbox', { name: 'Запрос агенту' })
  const selectedSkills = composer.locator('summary')

  await prompt.fill('$sum')
  const suggestion = composer.getByRole('button', { name: /\$summarize-notes/ })
  await expect(suggestion).toBeVisible()
  await suggestion.click()
  await expect(selectedSkills).toContainText('Скиллы (1)')
  await expect(prompt).toHaveValue('')
  expect(runs).toHaveLength(0)
  await selectedSkills.click()
  await composer.getByRole('checkbox', { name: 'summarize-notes' }).uncheck()
  await selectedSkills.click()

  await prompt.fill('$summarize-notes Сделай итог')
  await prompt.press('Enter')
  const run = page.getByTestId('harness-run')
  await expect(run).toBeVisible()
  expect(runs).toHaveLength(1)
  expect(runs[0]).toMatchObject({ prompt: 'Сделай итог', skills: ['summarize-notes'] })
  await expect(prompt).toHaveValue('')
  await composer.getByRole('button', { name: 'Остановить' }).click()
  await expect(run).toHaveCount(0)

  const plainText = '$unknown-token оставь в тексте'
  await prompt.fill(plainText)
  await prompt.press('Enter')
  await expect(run).toBeVisible()
  expect(runs).toHaveLength(2)
  expect(runs[1]?.prompt).toBe(plainText)
})

test('repairs HTTP authentication and distinguishes preserving, replacing and removing a token', async ({ page }) => {
  const { saves } = await openDesktop(page, [{
    id: 'mcp-remote', name: 'Рабочие заметки', enabled: true, connected: false, tools: [],
    transport: { type: 'http', url: 'https://mcp.example.test/mcp' },
    credential: { type: 'bearer' }, errorCode: 'auth_required',
  }])
  const panel = await openSettingsAction(page, 'MCP-серверы')
  await expect(panel.getByRole('status')).toContainText('Сервер отклонил токен')
  await panel.getByRole('button', { name: 'Заменить токен' }).click()

  const token = panel.getByLabel('Токен Bearer', { exact: true })
  await expect(token).toHaveAttribute('type', 'password')
  await expect(token).toHaveValue('')
  await expect(token).toBeFocused()
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-mcp-auth-fixture.png') })
  }
  const fakeToken = 'disposable-fixture-bearer-01'
  await token.fill(fakeToken)
  const endpoint = panel.getByLabel('Адрес', { exact: true })
  await endpoint.fill('http://mcp.example.test/mcp')
  const save = panel.getByRole('button', { name: 'Сохранить и подключить' })
  await save.click()
  await expect(panel.getByRole('alert')).toContainText('HTTPS или локальный адрес')
  await expect(endpoint).toBeFocused()
  expect(saves).toHaveLength(0)
  await endpoint.fill('https://mcp.example.test/mcp')
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[0]?.credential).toEqual({ type: 'bearer', token: fakeToken })
  await expect(panel.getByText('Токен сохранён', { exact: true })).toBeVisible()
  await expect(panel).not.toContainText(fakeToken)
  await expect(token).toHaveCount(0)

  await panel.getByRole('button', { name: 'Править' }).click()
  const disclosure = panel.getByRole('button', { name: 'Данные доступа', exact: true })
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await disclosure.click()
  const action = panel.getByRole('combobox', { name: 'Действие с данными доступа' })
  await expect(action).toHaveValue('keep')
  await expect(token).toHaveCount(0)
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[1]?.credential).toBeUndefined()

  await panel.getByRole('button', { name: 'Править' }).click()
  await disclosure.click()
  await action.selectOption('remove')
  await expect(token).toHaveCount(0)
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[2]?.credential).toBeNull()
  await expect(panel.getByText('Токен сохранён', { exact: true })).toHaveCount(0)

  await panel.getByRole('button', { name: 'Править' }).click()
  await endpoint.fill('http://127.0.0.1:9696/mcp')
  await disclosure.click()
  await token.fill(fakeToken)
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[3]).toMatchObject({
    config: { transport: { type: 'http', url: 'http://127.0.0.1:9696/mcp' } }, credential: { type: 'bearer', token: fakeToken },
  })
  await panel.getByRole('button', { name: 'Править' }).click()
  await endpoint.fill('https://different.example.test/mcp')
  await expect(panel.getByText('прежние данные доступа будут удалены', { exact: false })).toBeVisible()
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[4]?.credential).toBeUndefined()
  await expect(panel.getByText('Токен сохранён', { exact: true })).toHaveCount(0)
})

test('authorizes saved HTTP MCP servers in a browser and cancels pending OAuth by server ID', async ({ page }) => {
  const { oauthPackets } = await openDesktop(page, [{
    id: 'mcp-browser', name: 'Браузерные заметки', enabled: true, connected: false, tools: [], errorCode: 'auth_required',
    transport: { type: 'http', url: 'https://oauth-fixture.example.test/mcp' },
  }, {
    id: 'mcp-expired', name: 'Истёкшее подключение', enabled: true, connected: false, tools: [], errorCode: 'auth_required',
    transport: { type: 'http', url: 'https://expired-fixture.example.test/mcp' }, credential: { type: 'oauth' },
  }, {
    id: 'mcp-off', name: 'Выключенный сервер', enabled: false, connected: false, tools: [],
    transport: { type: 'http', url: 'https://off-fixture.example.test/mcp' },
  }])
  const panel = await openSettingsAction(page, 'MCP-серверы')
  const server = (name: string) => panel.locator('.settings-item').filter({ has: page.getByRole('heading', { name, exact: true }) })
  const notes = server('Браузерные заметки')
  const expired = server('Истёкшее подключение')
  await expect(expired.getByRole('button', { name: 'Войти снова', exact: true })).toBeVisible()
  await expect(expired.getByRole('button', { name: 'Ввести токен Bearer', exact: true })).toBeVisible()
  await expect(server('Выключенный сервер').getByRole('button', { name: 'Войти через браузер', exact: true })).toHaveCount(0)
  const authorize = notes.getByRole('button', { name: 'Войти через браузер', exact: true })
  const check = panel.getByRole('button', { name: 'Проверить подключения', exact: true })
  await authorize.press('Enter')
  await expect(notes.getByRole('status')).toContainText('Ожидаю входа в браузере')
  await expect(check).toBeDisabled()
  await expect.poll(() => oauthPackets).toEqual([{ action: 'connect', id: 'mcp-browser', clientId: undefined }])
  const cancel = notes.getByRole('button', { name: 'Отменить авторизацию', exact: true })
  if (process.env.ORBIT_DESKTOP_CAPTURE_DIR) {
    await page.screenshot({ path: join(process.env.ORBIT_DESKTOP_CAPTURE_DIR, 'orbit-mcp-oauth-fixture.png') })
  }
  await cancel.press('Enter')
  await expect(notes.getByRole('status')).toContainText('Отменяю авторизацию')
  await expect(cancel).toBeDisabled()
  await expect(authorize).toHaveCount(0)
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-oauth-cancel')))
  await expect(notes.getByText('Вход отменён.', { exact: true })).toBeVisible()
  await expect(check).toBeEnabled()
  await expect(authorize).toBeFocused()
  expect(oauthPackets.at(-1)).toEqual({ action: 'cancel', id: 'mcp-browser' })

  await notes.getByRole('button', { name: 'Client ID', exact: true }).click()
  const clientId = notes.getByRole('textbox', { name: 'Публичный Client ID' })
  await expect(clientId).toBeFocused()
  await clientId.fill('fixture-public-client')
  await clientId.press('Enter')
  await expect(notes.getByRole('status')).toContainText('Ожидаю входа в браузере')
  await expect.poll(() => oauthPackets.at(-1)).toEqual({ action: 'connect', id: 'mcp-browser', clientId: 'fixture-public-client' })
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-oauth')))
  await expect(notes.getByText('Доступ OAuth сохранён', { exact: true })).toBeVisible()
  await expect(notes.getByRole('checkbox', { name: 'Подключён' })).toBeChecked()
  await expect(cancel).toHaveCount(0)
  await expect(notes.locator('input[type="password"]')).toHaveCount(0)

  await expired.getByRole('button', { name: 'Войти снова', exact: true }).click()
  await expect(expired.getByRole('status')).toContainText('Ожидаю входа в браузере')
  await page.getByRole('region', { name: 'Настройки', exact: true }).getByRole('button', { name: 'К диалогу', exact: true }).click()
  await expect.poll(() => oauthPackets.at(-1)).toEqual({ action: 'cancel', id: 'mcp-expired' })
  await page.evaluate(() => window.dispatchEvent(new Event('finish-fixture-oauth-cancel')))
  await openSettingsAction(page, 'MCP-серверы')
  await expect(expired.getByRole('button', { name: 'Войти снова', exact: true })).toBeEnabled()
})

test('keeps stdio settings drafts across transports and only submits the chosen masked environment secret', async ({ page }) => {
  const { saves } = await openDesktop(page)
  const panel = await openSettingsAction(page, 'MCP-серверы')
  await panel.getByRole('button', { name: '+ Подключить MCP' }).click()
  await panel.getByLabel('Имя', { exact: true }).fill('Локальные заметки')
  const command = panel.getByLabel('Команда', { exact: true })
  const args = panel.getByLabel('Аргументы · один на строку', { exact: true })
  await command.fill('/path/to/fixture')
  await args.fill('--notes\nlocal')
  const transport = panel.getByLabel('Транспорт', { exact: true })
  await transport.selectOption('http')
  await panel.getByLabel('Адрес', { exact: true }).fill('http://127.0.0.1:9696/mcp')
  const disclosure = panel.getByRole('button', { name: 'Данные доступа', exact: true })
  await disclosure.click()
  await panel.getByLabel('Токен Bearer', { exact: true }).fill('discard-this-fixture-bearer')
  await transport.selectOption('stdio')
  await expect(command).toHaveValue('/path/to/fixture')
  await expect(args).toHaveValue('--notes\nlocal')
  await disclosure.click()
  const name = panel.getByLabel('Имя переменной', { exact: true })
  const value = panel.getByLabel('Значение переменной', { exact: true })
  await expect(value).toHaveAttribute('type', 'password')
  await expect(value).toHaveValue('')
  const fakeValue = 'fixture local test value'
  await value.fill(fakeValue)
  await name.fill('1 INVALID')
  const save = panel.getByRole('button', { name: 'Сохранить', exact: true })
  await save.click()
  await expect(name).toBeFocused()
  expect(saves).toHaveLength(0)
  await name.fill('GITHUB_PERSONAL_ACCESS_TOKEN')
  await save.click()
  await expect(panel.getByRole('button', { name: 'Править' })).toBeVisible()
  expect(saves[0]).toMatchObject({
    config: { enabled: false, transport: { type: 'stdio', command: '/path/to/fixture', args: ['--notes', 'local'] } },
    credential: { type: 'env', name: 'GITHUB_PERSONAL_ACCESS_TOKEN', value: fakeValue },
  })
  await expect(panel.getByText('Переменная GITHUB_PERSONAL_ACCESS_TOKEN сохранена', { exact: true })).toBeVisible()
  await expect(panel).not.toContainText(fakeValue)
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0])
})
