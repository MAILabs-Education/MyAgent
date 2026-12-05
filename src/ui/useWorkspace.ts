import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ApiError, ChatDetail, ChatMessage, ChatSummary, DocumentInfo, ModelInfo, RunEvent, RunRequest,
  RunStatus, SessionInfo, ToolStep,
} from '../shared/contracts.js'

class RequestError extends Error {
  code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.code = code
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init })
  if (!response.ok) {
    const error = await response.json().catch(() => undefined) as ApiError | undefined
    throw new RequestError(error?.message ?? 'Не удалось выполнить запрос. Попробуйте ещё раз.', error?.code)
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

function post<T>(url: string, body?: unknown) {
  return request<T>(url, {
    method: 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
}

type ActiveRun = {
  id: string
  chatId: string
  text: string
  tools: ToolStep[]
  reconnecting: boolean
}

type Notice = { text: string; tone?: 'error'; usage?: boolean }

const authNotices: Record<string, string> = {
  denied: 'Вход отменён. Попробуйте ещё раз, когда будете готовы.',
  invalid: 'Не удалось подтвердить вход. Начните заново.',
  unavailable: 'Сервис авторизации недоступен. Попробуйте ещё раз.',
  'plan-disabled': 'План ChatGPT пока не подключён. Разрешите его использование в окне входа.',
}

const rememberedChat = 'myagent.active-chat'

function updatedTools(steps: ToolStep[], next: ToolStep) {
  return steps.some(step => step.id === next.id)
    ? steps.map(step => step.id === next.id ? next : step)
    : [...steps, next]
}

export function useWorkspace() {
  const [session, setSession] = useState<SessionInfo>()
  const [sessionLoading, setSessionLoading] = useState(true)
  const [chats, setChats] = useState<ChatSummary[]>([])
  const [chat, setChat] = useState<ChatDetail>()
  const [models, setModels] = useState<ModelInfo[]>([])
  const [model, setModel] = useState('')
  const [active, setActive] = useState<ActiveRun>()
  const [lastStatus, setLastStatus] = useState<RunStatus>()
  const [pending, setPending] = useState<'chat' | 'send' | 'upload' | 'auth' | 'cancel'>()
  const [notice, setNotice] = useState<Notice>()
  const source = useRef<EventSource | null>(null)
  const locked = useRef(false)
  const selectedChat = useRef<string | undefined>(undefined)
  const lastRequest = useRef<(RunRequest & { chatId: string }) | undefined>(undefined)

  const report = useCallback((error: unknown) => {
    const details = error instanceof Error ? error.message : 'Не удалось выполнить запрос.'
    const code = error instanceof RequestError ? error.code : undefined
    setNotice({ text: details, tone: 'error', usage: /limit|quota/i.test(code ?? '') })
  }, [])

  const refreshChats = useCallback(async () => {
    const result = await request<{ chats: ChatSummary[] }>('/api/chats')
    setChats(result.chats)
    return result.chats
  }, [])

  const observeRun = useCallback((runId: string, chatId: string) => {
    source.current?.close()
    setActive({ id: runId, chatId, text: '', tools: [], reconnecting: false })
    setLastStatus('running')
    const events = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`)
    source.current = events

    events.onopen = () => {
      setActive(current => current?.id === runId ? { ...current, reconnecting: false } : current)
    }
    events.onerror = () => {
      if (source.current !== events) return
      setActive(current => current?.id === runId ? { ...current, reconnecting: true } : current)
      if (events.readyState !== EventSource.CLOSED) return
      void request<ChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`)
        .then(detail => {
          if (selectedChat.current !== chatId || source.current !== events) return
          if (!detail.activeRunId) {
            setChat(detail)
            setActive(undefined)
            setLastStatus(detail.messages.at(-1)?.status)
          }
        })
        .catch(report)
    }
    events.onmessage = ({ data }) => {
      if (source.current !== events) return
      let event: RunEvent
      try {
        event = JSON.parse(data) as RunEvent
      } catch {
        return
      }
      switch (event.type) {
        case 'text.delta':
          setActive(current => current?.id === runId ? { ...current, text: current.text + event.delta } : current)
          break
        case 'tool.started':
        case 'tool.finished':
          setActive(current => current?.id === runId
            ? { ...current, tools: updatedTools(current.tools, event.step) }
            : current)
          break
        case 'run.finished':
          events.close()
          setLastStatus(event.status)
          setActive(undefined)
          if (event.message) {
            const message = event.message
            setChat(current => current?.id === chatId
              ? { ...current, messages: [...current.messages.filter(item => item.id !== message.id), message] }
              : current)
          }
          if (event.error) report(new RequestError(event.error.message, event.error.code))
          void request<ChatDetail>(`/api/chats/${encodeURIComponent(chatId)}`)
            .then(detail => {
              if (selectedChat.current === chatId && source.current === events) setChat(detail)
            })
            .catch(report)
          void refreshChats().catch(report)
          break
      }
    }
  }, [refreshChats, report])

  const showChat = useCallback((detail: ChatDetail) => {
    source.current?.close()
    source.current = null
    selectedChat.current = detail.id
    localStorage.setItem(rememberedChat, detail.id)
    setChat(detail)
    setActive(undefined)
    setLastStatus(detail.messages.at(-1)?.status)
    if (detail.activeRunId) observeRun(detail.activeRunId, detail.id)
  }, [observeRun])

  const loadSession = useCallback(async () => {
    setSessionLoading(true)
    try {
      setSession(await request<SessionInfo>('/api/session'))
    } catch (error) {
      report(error)
    } finally {
      setSessionLoading(false)
    }
  }, [report])

  useEffect(() => {
    const url = new URL(window.location.href)
    const result = url.searchParams.get('auth')
    if (result && authNotices[result]) setNotice({ text: authNotices[result], tone: 'error' })
    if (result) {
      url.searchParams.delete('auth')
      window.history.replaceState(null, '', url.pathname + url.search + url.hash)
    }
    void loadSession()
    return () => source.current?.close()
  }, [loadSession])

  useEffect(() => {
    if (!session?.planEnabled) return
    let cancelled = false
    void refreshChats().then(async items => {
      if (cancelled || selectedChat.current) return
      const picked = items.find(item => item.id === localStorage.getItem(rememberedChat)) ?? items[0]
      if (!picked) return
      const detail = await request<ChatDetail>(`/api/chats/${encodeURIComponent(picked.id)}`)
      if (!cancelled && !selectedChat.current) showChat(detail)
    }).catch(report)
    void request<{ models: ModelInfo[] }>('/api/models')
      .then(result => {
        if (cancelled) return
        setModels(result.models)
        setModel(current => result.models.some(item => item.slug === current) ? current : (result.models[0]?.slug ?? ''))
      })
      .catch(report)
    return () => { cancelled = true }
  }, [session?.planEnabled, refreshChats, report, showChat])

  async function createChat() {
    const detail = await post<ChatDetail>('/api/chats')
    showChat(detail)
    setChats(previous => [detail, ...previous.filter(item => item.id !== detail.id)])
    return detail
  }

  async function guarded<T>(activity: typeof pending, work: () => Promise<T>) {
    if (locked.current) return undefined
    locked.current = true
    setPending(activity)
    setNotice(undefined)
    try {
      return await work()
    } catch (error) {
      report(error)
      return undefined
    } finally {
      locked.current = false
      setPending(undefined)
    }
  }

  async function openChat(id: string) {
    if (id === selectedChat.current) return
    await guarded('chat', async () => showChat(await request<ChatDetail>(`/api/chats/${encodeURIComponent(id)}`)))
  }

  function newChat() {
    return guarded('chat', createChat)
  }

  function send(prompt: string, web: boolean) {
    if (!prompt.trim() || !model || active) return Promise.resolve(undefined)
    return guarded('send', async () => {
      const current = chat ?? await createChat()
      const existing = lastRequest.current
      const payload = {
        requestId: existing?.chatId === current.id && existing.prompt === prompt && existing.web === web && existing.model === model
          ? existing.requestId
          : crypto.randomUUID(),
        prompt,
        web,
        model,
      }
      lastRequest.current = { ...payload, chatId: current.id }
      const { runId } = await post<{ runId: string }>(`/api/chats/${encodeURIComponent(current.id)}/runs`, payload)
      lastRequest.current = undefined
      const message: ChatMessage = { id: payload.requestId, text: prompt, role: 'user', sources: [], tools: [] }
      setChat(previous => previous?.id === current.id ? { ...previous, messages: [...previous.messages, message] } : previous)
      observeRun(runId, current.id)
      return runId
    })
  }

  function cancel() {
    if (!active) return
    return guarded('cancel', () => post<void>(`/api/runs/${encodeURIComponent(active.id)}/cancel`))
  }

  function upload(file: File) {
    return guarded('upload', async () => {
      if (!/\.(pdf|md|txt)$/i.test(file.name)) throw new Error('Выберите файл PDF, Markdown или TXT.')
      if (file.size > 10 * 1024 * 1024) throw new Error('Размер файла превышает 10 МБ.')
      if ((chat?.documents.length ?? 0) >= 5) throw new Error('К диалогу можно прикрепить до пяти файлов.')
      const current = chat ?? await createChat()
      const data = new FormData()
      data.append('file', file)
      const document = await request<DocumentInfo>(`/api/chats/${encodeURIComponent(current.id)}/documents`, {
        method: 'POST', body: data,
      })
      setChat(previous => previous?.id === current.id ? { ...previous, documents: [...previous.documents, document] } : previous)
      return document
    })
  }

  function signIn(accountId?: string, enablePlan?: boolean) {
    return guarded('auth', async () => {
      const { url } = await post<{ url: string }>('/auth/start', {
        ...(accountId ? { accountId } : {}),
        ...(enablePlan === undefined ? {} : { enablePlan }),
      })
      window.location.assign(url)
    })
  }

  function signOut() {
    return guarded('auth', async () => {
      const { revoked } = await post<{ revoked: boolean }>('/auth/logout')
      source.current?.close()
      source.current = null
      selectedChat.current = undefined
      setChat(undefined)
      setChats([])
      setActive(undefined)
      setModels([])
      setLastStatus(undefined)
      localStorage.removeItem(rememberedChat)
      setSession(undefined)

      await loadSession()
      if (!revoked) {
        setNotice({ text: 'Вы вышли из Orbit. Отзыв доступа не подтверждён. Его можно отключить в настройках ChatGPT.', tone: 'error', usage: true })
      }
    })
  }

  function acknowledge() {
    setSession(current => current ? { ...current, firstPlanUse: false } : current)
    void post<void>('/api/session/ack').catch(report)
  }

  return {
    session, sessionLoading, chats, chat, models, model, setModel, active, lastStatus, pending, notice,
    dismissNotice: () => setNotice(undefined), loadSession, openChat, newChat, send, cancel, upload, signIn, signOut, acknowledge,
  }
}
