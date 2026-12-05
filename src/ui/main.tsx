import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { DocumentSource, ToolStep } from '../shared/contracts.js'
import { MessageContent } from './MessageContent.js'
import { OrbitCanvas } from './OrbitCanvas.js'
import type { OrbitPhase } from './OrbitCanvas.js'
import { useWorkspace } from './useWorkspace.js'
import './styles.css'

type Workspace = ReturnType<typeof useWorkspace>

const phaseLabels: Record<OrbitPhase, string> = {
  idle: 'Готов к работе',
  generating: 'Готовлю ответ',
  tool: 'Использую инструмент',
  error: 'Ошибка выполнения',
}

const suggestions = [
  { icon: '≡', label: 'Разобрать документ', hint: 'Кратко перескажи приложенный документ и выдели, что нужно сделать.' },
  { icon: '⌕', label: 'Проверить источники', hint: 'Найди официальные требования лабораторной MAILabs-Education/MyAgent и составь чек-лист со ссылками.', web: true },
  { icon: '↳', label: 'Составить план', hint: 'Помоги спланировать небольшой проект. Начни с вопросов о цели и ожидаемом результате.' },
]

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true"><i /></span>
      <span className="brand-type">Orbit<span>MyAgent</span></span>
    </div>
  )
}

function Notice({ workspace }: { workspace: Workspace }) {
  const { notice, session, dismissNotice } = workspace
  if (!notice) return null
  return (
    <div className={`notice ${notice.tone ?? ''}`} role="alert">
      <span>{notice.text} {notice.usage && session && <a href={session.usageUrl} target="_blank" rel="noreferrer">Управление лимитами</a>}</span>
      <button className="icon-button" type="button" onClick={dismissNotice} aria-label="Закрыть сообщение">×</button>
    </div>
  )
}

function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog
      className="modal"
      ref={ref}
      aria-label={title}
      onCancel={event => {
        event.preventDefault()
        close()
      }}
    >
      <div className="modal-heading">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label="Закрыть" onClick={close}>×</button>
      </div>
      {children}
    </dialog>
  )
}

function SignIn({ workspace }: { workspace: Workspace }) {
  const { session, sessionLoading, pending, signIn, signOut, loadSession } = workspace
  return (
    <main className="signin">
      <header className="signin-header"><Brand /></header>
      <div className="signin-grid">
        <section className="signin-content" aria-labelledby="signin-title">
          <h1 id="signin-title">Ваше рабочее<br />пространство.</h1>
          <p>Изучайте документы, сверяйте источники и продолжайте работу в одном диалоге.</p>
          <Notice workspace={workspace} />
          {sessionLoading
            ? <span className="signin-loading" role="status">Проверяю подключение…</span>
            : !session
              ? <button className="primary-button" type="button" onClick={() => void loadSession()}>Повторить подключение</button>
              : <>
                <button className="sign-in-button" data-oai-siwc-button="" type="button" onClick={() => void signIn(undefined, session.authenticated && !session.planEnabled ? true : undefined)} disabled={pending === 'auth'}>
                  Continue with ChatGPT<span aria-hidden="true" className="continue-arrow">↗</span>
                </button>
                {session.savedAccounts?.length ? (
                  <div className="saved-accounts" aria-label="Сохранённые аккаунты">
                    {session.savedAccounts.map(account => (
                      <button key={account.id} className="plain-button" data-oai-siwc-button="" type="button" disabled={pending === 'auth'} onClick={() => void signIn(account.id, session.authenticated && !session.planEnabled ? true : undefined)}>
                        {account.email ?? account.name ?? 'ChatGPT'} <span aria-hidden="true">↗</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                <p className="signin-caption">Поддерживаемые запросы используют ваш план ChatGPT.</p>
                {session.authenticated && (
                  <button className="plain-button" type="button" disabled={pending === 'auth'} onClick={() => void signOut()}>Выйти</button>
                )}
              </>}
        </section>
        <div className="signin-visual" aria-hidden="true">
          <span className="frame-corner left-top" /><span className="frame-corner right-top" />
          <span className="frame-corner left-bottom" /><span className="frame-corner right-bottom" />
          <OrbitCanvas phase="idle" />
        </div>
      </div>
    </main>
  )
}

function Rail({ workspace }: { workspace: Workspace }) {
  const { chat, chats, session, pending, newChat, openChat, signOut } = workspace
  const [expanded, setExpanded] = useState(false)
  const account = session?.account?.name ?? session?.account?.email ?? 'ChatGPT'
  return (
    <aside className={`rail${expanded ? ' expanded' : ''}`} aria-label="Диалоги">
      <div className="rail-header">
        <Brand />
        <button className="icon-button rail-toggle" type="button" aria-expanded={expanded} aria-controls="chat-navigation" onClick={() => setExpanded(!expanded)} aria-label="Список диалогов">
          {expanded ? '×' : '≡'}
        </button>
      </div>
      <div className="rail-navigation" id="chat-navigation">
        <button className="new-chat" type="button" onClick={() => { void newChat(); setExpanded(false) }} disabled={Boolean(pending)}>
          <span aria-hidden="true">＋</span>Новый диалог
        </button>
        <nav className="chat-navigation" aria-label="История диалогов">
          <h2>Диалоги</h2>
          {chats.length === 0 && <p>История пока пуста</p>}
          {chats.map(item => (
            <button
              key={item.id}
              type="button"
              disabled={Boolean(pending)}
              className="chat-link"
              aria-current={chat?.id === item.id ? 'page' : undefined}
              onClick={() => { void openChat(item.id); setExpanded(false) }}
              title={item.title}
            ><span aria-hidden="true" className="chat-link-icon">◫</span><span>{item.title}</span></button>
          ))}
        </nav>
        <div className="rail-account">
          <div className="account-name"><span aria-hidden="true" className="account-dot" /><span title={account}>{account}</span></div>
          <button type="button" onClick={() => void signOut()} disabled={Boolean(pending)} className="plain-button">Выйти</button>
        </div>
      </div>
    </aside>
  )
}

function Trace({ phase, steps, status }: { phase: OrbitPhase; steps: ToolStep[]; status: string }) {
  return (
    <aside className="trace-panel" aria-label="Работа агента" data-phase={phase}>
      <div className="trace-stage">
        <span className="frame-corner left-top" /><span className="frame-corner right-top" />
        <span className="frame-corner left-bottom" /><span className="frame-corner right-bottom" />
        <OrbitCanvas phase={phase} />
      </div>
      <div className="trace-state" role="status">
        <span className="status-dot" aria-hidden="true" />{status}
      </div>
      <details className="trace" open>
        <summary>Журнал инструментов <span className="step-count">{steps.length}</span></summary>
        {steps.length === 0 ? <p className="trace-empty">Вызовы появятся здесь.</p> : (
          <ol className="tool-list">
            {steps.map(step => (
              <li key={step.id} data-status={step.status}>
                <span className="step-symbol" aria-hidden="true">{step.status === 'completed' ? '✓' : step.status === 'failed' ? '!' : '↻'}</span>
                <div>
                  <span className="step-name">{step.tool === 'web_search' ? 'Веб-поиск' : 'Поиск по документам'}</span>
                  <span className="step-summary">{step.summary}</span>
                  <span className="visually-hidden">{step.status === 'completed' ? 'Завершён' : step.status === 'failed' ? 'Ошибка' : 'Выполняется'}</span>
                </div>
              </li>
            ))}
          </ol>
        )}
      </details>
    </aside>
  )
}

function ChatView({ workspace }: { workspace: Workspace }) {
  const { chat, active, lastStatus, models, model, setModel, session, pending, send, cancel, upload, acknowledge } = workspace
  const [draft, setDraft] = useState('')
  const [web, setWeb] = useState(false)
  const [preview, setPreview] = useState<DocumentSource>()
  const [privacy, setPrivacy] = useState(false)
  const [attachApproved, setAttachApproved] = useState(() => sessionStorage.getItem('myagent.file-notice') === 'yes')
  const composer = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const messages = chat?.messages ?? []
  const latestAssistant = messages.findLast(message => message.role === 'assistant')
  const steps = active?.tools ?? latestAssistant?.tools ?? []
  const phase: OrbitPhase = active
    ? active.tools.some(tool => tool.status === 'running') ? 'tool' : 'generating'
    : lastStatus === 'failed' ? 'error' : 'idle'
  const stateLabel = active?.reconnecting
    ? 'Переподключаюсь к ответу'
    : lastStatus === 'cancelled'
      ? 'Ответ остановлен'
      : phaseLabels[phase]

  useEffect(() => {
    if (followLatest.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [messages.length, active?.text, chat?.id])

  async function submit() {
    const text = draft.trim()
    if (!text || active || pending) return
    followLatest.current = true
    if (await send(text, web)) {
      setDraft(current => current === draft ? '' : current)
      composer.current?.focus()
    }
  }

  return (
    <main className="workspace">
      <Rail workspace={workspace} />
      <section className="conversation" aria-label="Диалог">
        <header className="conversation-header">
          <h1>{chat?.title ?? 'Новый диалог'}</h1>
          <label className="model-picker">
            <span className="visually-hidden">Модель</span>
            <select value={model} onChange={event => setModel(event.target.value)} disabled={Boolean(active || pending) || !models.length}>
              {models.length ? models.map(option => <option key={option.slug} value={option.slug}>{option.displayName}</option>) : <option value="">Подключение модели</option>}
            </select>
          </label>
        </header>
        <div
          ref={scroll}
          className="conversation-scroll"
          onScroll={event => {
            const node = event.currentTarget
            followLatest.current = node.scrollHeight - node.clientHeight - node.scrollTop < 110
          }}
        >
          {messages.length === 0 && !active ? (
            <section className="empty" aria-labelledby="empty-title">
              <span className="empty-orbit" aria-hidden="true">✳</span>
              <h2 id="empty-title">Чем займёмся?</h2>
              <p>Задайте вопрос или добавьте материал для работы.</p>
              <div className="suggestions">
                {suggestions.map(suggestion => (
                  <button key={suggestion.label} type="button" onClick={() => {
                    setDraft(suggestion.hint)
                    if (suggestion.web) setWeb(true)
                    composer.current?.focus()
                  }}>
                    <span className="suggestion-icon" aria-hidden="true">{suggestion.icon}</span>
                    {suggestion.label}
                    <span className="suggestion-arrow" aria-hidden="true">↗</span>
                  </button>
                ))}
              </div>
            </section>
          ) : (
            <div className="messages">
              {messages.map(message => (
                <article key={message.id} className={`message ${message.role}`} aria-label={message.role === 'user' ? 'Ваше сообщение' : 'Ответ Orbit'}>
                  <div className="message-label">{message.role === 'user' ? 'Вы' : 'Orbit'}</div>
                  <div className="message-body">
                    {message.role === 'assistant'
                      ? <MessageContent message={message} showDocument={setPreview} />
                      : <p className="user-text">{message.text}</p>}
                    {message.status === 'cancelled' && <p className="message-status">Ответ остановлен</p>}
                    {message.status === 'failed' && !message.text && <p className="message-status">Ответ прерван</p>}

                  </div>
                </article>
              ))}
              {active && (
                <article className="message assistant" aria-label="Текущий ответ Orbit">
                  <div className="message-label">Orbit</div>
                  <div className="message-body streaming">
                    {active.text ? <MessageContent message={{ text: active.text, sources: [] }} showDocument={setPreview} /> : <p className="message-status">{stateLabel}…</p>}
                  </div>
                </article>
              )}
            </div>
          )}
        </div>
        <div className="composer-wrap">
          <Notice workspace={workspace} />
          {Boolean(chat?.documents.length) && <ul className="attachments" aria-label="Файлы диалога">
            {chat?.documents.map(file => <li key={file.id}><span aria-hidden="true">◇</span> {file.name}</li>)}
          </ul>}
          <form className="composer" onSubmit={event => { event.preventDefault(); void submit() }}>
            <textarea
              ref={composer}
              aria-label="Сообщение"
              placeholder="Напишите сообщение…"
              value={draft}
              maxLength={20000}
              rows={2}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <input ref={fileInput} hidden type="file" accept=".pdf,.md,.txt" data-testid="attachment-input" onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void upload(file)
            }} />
            <div className="composer-toolbar">
              <button type="button" className="composer-tool" disabled={Boolean(active || pending)} onClick={() => {
                if (attachApproved) fileInput.current?.click()
                else setPrivacy(true)
              }}>
                <span aria-hidden="true">＋</span><span>Файл</span>
              </button>
              <button type="button" className="composer-tool" aria-pressed={web} disabled={Boolean(active || pending)} onClick={() => setWeb(!web)}>
                <span aria-hidden="true">◎</span><span>Веб-поиск</span>
              </button>
              {pending === 'upload' && <span className="upload-status" role="status">Загружаю…</span>}
              {active
                ? <button type="button" className="send-button stop-button" title="Остановить ответ" aria-label="Остановить ответ" disabled={pending === 'cancel'} onClick={() => void cancel()}><span aria-hidden="true">■</span></button>
                : <button type="submit" className="send-button" title="Отправить" aria-label="Отправить" disabled={!draft.trim() || !model || Boolean(pending)}><span aria-hidden="true">↑</span></button>}
            </div>
          </form>
          {session && <p className="usage"><span aria-hidden="true" />Используется план ChatGPT <a href={session.usageUrl} target="_blank" rel="noreferrer">Управление лимитами ↗</a></p>}
        </div>
      </section>
      <Trace phase={phase} steps={steps} status={stateLabel} />
      {session?.firstPlanUse && (
        <Modal title="Используется план ChatGPT" close={acknowledge}>
          <p>Поддерживаемые запросы Orbit используют ваш план ChatGPT. Лимиты и разрешения можно проверять в настройках ChatGPT.</p>
          <div className="modal-actions"><a href={session.usageUrl} target="_blank" rel="noreferrer">Управление лимитами</a><button type="button" className="primary-button" onClick={acknowledge}>Понятно</button></div>
        </Modal>
      )}
      {privacy && (
        <Modal title="Работа с файлами" close={() => setPrivacy(false)}>
          <p>Индекс хранится на этом компьютере. Чтобы ответить на вопрос, Orbit передаёт модели найденные фрагменты файла.</p>
          <div className="modal-actions"><button type="button" className="plain-button" onClick={() => setPrivacy(false)}>Отмена</button>
            <button type="button" className="primary-button" onClick={() => {
              sessionStorage.setItem('myagent.file-notice', 'yes')
              setAttachApproved(true)
              setPrivacy(false)
              fileInput.current?.click()
            }}>Выбрать файл</button></div>
        </Modal>
      )}
      {preview && (
        <Modal title={preview.name} close={() => setPreview(undefined)}>
          <p className="source-location">{preview.location}</p>
          <blockquote>{preview.excerpt}</blockquote>
        </Modal>
      )}
    </main>
  )
}

function App() {
  const workspace = useWorkspace()
  return workspace.session?.planEnabled ? <ChatView workspace={workspace} /> : <SignIn workspace={workspace} />
}

const root = document.getElementById('root')
if (!root) throw new Error('В HTML отсутствует корневой элемент Orbit.')
createRoot(root).render(<App />)
