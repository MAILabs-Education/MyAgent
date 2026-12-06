import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { McpConfig, McpCredential, McpCredentialInfo, McpInfo, SkillImportPreview, SkillScriptInfo } from "../../shared/desktop.js";
import { isMcpCredentialEndpoint, mcpBearerMaxLength, mcpEnvNameMaxLength, mcpEnvNamePattern, mcpEnvValueMaxLength } from "../../shared/mcp-auth.js";
import type { ConsoleState } from "./useConsole.js";

export type ControlPanel = "account" | "skills" | "mcp" | "portfolio" | "layout" | "components" | "commands" | "source" | "trace" | "project" | "project-edits" | "navigation";

const headings: Record<ControlPanel, string> = {
  account: "Подключение", skills: "Скиллы", mcp: "MCP-серверы", portfolio: "Автообновление", layout: "Оформление", components: "Библиотека компонентов", commands: "Команды",
  source: "Источник", trace: "Трасса", project: "Рабочая папка", "project-edits": "Правки проекта", navigation: "Панель Orbit",
};

export function Panel({ kind, title = headings[kind], close, children }: { kind: ControlPanel; title?: string; close(): void; children: ReactNode }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = box.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  return (
    <dialog className={`panel ${kind === "commands" ? "commands-dialog" : kind === "project-edits" ? "project-edits-dialog" : ""}`} data-panel-kind={kind} ref={box} aria-labelledby="panel-title"
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="panel-shell">
        <header className="panel-title"><span className="literal" aria-hidden="true">$</span>
          <h2 id="panel-title">{title}</h2><button className="text-button mono" aria-label="Закрыть" onClick={close}>[x]</button>
        </header>
        <div className="panel-scroll">{children}</div>
      </div>
    </dialog>
  );
}

export function ProjectEditReview({ state }: { state: ConsoleState }) {
  const [selectedId, setSelectedId] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const empty = useRef<HTMLParagraphElement>(null);
  const edits = state.chat?.projectEdits ?? [];
  const current = edits.find(edit => edit.id === selectedId) ?? edits[0];
  const currentId = current?.id;
  const busy = !state.bridge || state.running || Boolean(state.activity);

  useEffect(() => {
    const frame = requestAnimationFrame(() => (heading.current ?? empty.current)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [currentId]);

  if (!current) return <section className="settings-section"><p ref={empty} tabIndex={-1}>Все правки рассмотрены.</p></section>;

  return (
    <section className="settings-section project-edit-review">
      {edits.length > 1 && <div className="project-edit-files" role="group" aria-label="Предложенные правки">
        {edits.map(edit => <button key={edit.id} type="button" className="text-button mono" aria-label={`Просмотреть правку ${edit.path}`}
          aria-pressed={edit.id === current.id} onClick={() => { state.setNotice(undefined); setSelectedId(edit.id); }}>
          <span className="literal" aria-hidden="true">{edit.id === current.id ? "[>]" : "[ ]"}</span><span>{edit.path}</span>
        </button>)}
      </div>}
      <h3 ref={heading} tabIndex={-1} className="mono">{current.path}</h3>
      <p className="muted">Начало фрагмента · строка {current.startLine}</p>
      <div className="project-edit-compare">
        <section className="project-edit-before">
          <h4><span className="mono" aria-hidden="true">[-]</span> До</h4>
          {current.before === null ? <p className="muted">Файл будет создан.</p> :
            <pre key={current.id} role="region" aria-label="Исходный текст" tabIndex={0}><code>{current.before}</code></pre>}
        </section>
        <section className="project-edit-after">
          <h4><span className="mono" aria-hidden="true">[+]</span> После</h4>
          <pre key={current.id} role="region" aria-label="Новый текст" tabIndex={0}><code>{current.after}</code></pre>
        </section>
      </div>
      <div className="settings-actions project-edit-actions">
        <button type="button" className="button primary" disabled={busy}
          onClick={() => void state.resolveProjectEdit(current.id, "apply")}>Применить</button>
        <button type="button" className="button" disabled={busy}
          onClick={() => void state.resolveProjectEdit(current.id, "discard")}>Отклонить правку</button>
      </div>
    </section>
  );
}

export function ProjectFolder({ state, close }: { state: ConsoleState; close(): void }) {
  const unavailable = !state.bridge || !state.session?.planEnabled || state.running || Boolean(state.activity);
  return (
    <section className="settings-section">
      <p className="muted" id="project-folder-access">
        Агент сможет читать текстовые файлы из выбранной папки и передавать найденные фрагменты модели.
        Запись в файл требует подтверждения каждой правки.
      </p>
      <div className="settings-actions">
        <button type="button" className="button primary" disabled={unavailable} aria-describedby="project-folder-access"
          onClick={async () => { await state.chooseProjectFolder(); close(); }}>Выбрать папку</button>
      </div>
    </section>
  );
}

export function Account({ state }: { state: ConsoleState }) {
  const { session, bridge, models, activity } = state;
  return (
    <section className="settings-section">
      <dl className="definition">
        <div><dt>Провайдер</dt><dd>ChatGPT</dd></div>
        <div><dt>Аккаунт</dt><dd>{session?.account?.email ?? session?.account?.name ?? (session?.authenticated ? "Вход выполнен" : "Вход не выполнен")}</dd></div>
        <div><dt>Модели</dt><dd>{models.length || "—"}</dd></div>
      </dl>
      {!bridge && <p className="notice" role="status">Подключение доступно из приложения Orbit Desktop.</p>}
      {session?.authenticated && !session.planEnabled &&
        <p className="notice" role="status">Разрешите использование плана ChatGPT, чтобы запустить агента.</p>}
      <div className="settings-actions">
        {session?.planEnabled
          ? <button className="button" disabled={Boolean(activity)} onClick={state.signOut}>Выйти</button>
          : <button className="button primary" disabled={!bridge || Boolean(activity)} onClick={state.signIn} data-testid="desktop-sign-in">
            Continue with ChatGPT</button>}
        {session?.planEnabled && <button className="text-button" disabled={Boolean(activity)} onClick={state.refreshModels}>Обновить модели</button>}
        {session?.usageUrl && <button className="text-button" onClick={() => state.openSource(session.usageUrl)}>Лимиты ChatGPT ↗</button>}
      </div>
      {activity && <p className="muted" role="status">{activity}</p>}
      {models.length > 0 && <ul className="model-list">{models.map(model => <li key={model.slug}>{model.displayName}</li>)}</ul>}
    </section>
  );
}

type ScriptSnapshot = Pick<SkillScriptInfo, "path" | "digest"> & { name: string };
type ScriptRead = { status: "loading" | "unavailable" } | { status: "ready"; source: string };

const scriptButtonId = (name: string, path: string) => `inspect-skill-${encodeURIComponent(JSON.stringify([name, path]))}`;

function SkillScriptPreview({ state, snapshot, close }: { state: ConsoleState; snapshot: ScriptSnapshot; close(): void }) {
  const { bridge, report, setExtension } = state;
  const { name, path, digest } = snapshot;
  const [read, setRead] = useState<ScriptRead>({ status: "loading" });
  const heading = useRef<HTMLHeadingElement>(null);
  const current = state.extensions.skills.find(skill => skill.name === name)?.scripts?.find(script => script.path === path && script.digest === digest);
  const viewedSource = read.status === "ready" && current ? read.source : undefined;

  useEffect(() => {
    heading.current?.focus();
    if (!bridge) return;
    let active = true;
    void bridge.readSkillScript(name, path, digest).then(source => {
      if (active) setRead({ status: "ready", source });
    }).catch(reason => {
      if (!active) return;
      setRead({ status: "unavailable" });
      report(reason);
    });
    return () => { active = false; };
  }, [bridge, name, path, digest, report]);

  function grant() {
    if (viewedSource === undefined || !current || current.approved) return;
    void setExtension(async api => {
      try {
        const result = await api.setSkillScript(name, path, digest, true);
        close();
        return result;
      } catch (reason) {
        setRead({ status: "unavailable" });
        report(reason);
        return api.extensions().catch(() => state.extensions);
      }
    });
  }

  function backToSkills() {
    if (read.status !== "unavailable" || !current) { close(); return; }
    void setExtension(async api => {
      const result = await api.extensions().catch(() => state.extensions);
      close();
      return result;
    });
  }

  return (
    <section className="settings-section skill-script-preview">
      <h3 ref={heading} tabIndex={-1}>Исходник JS-помощника</h3>
      <p className="mono">{name} / {path}</p>
      <dl className="skill-script-fingerprint mono"><dt>SHA-256</dt><dd><code>{digest}</code></dd></dl>
      {read.status === "loading" && <p className="muted" role="status">Читаю исходник…</p>}
      {(read.status === "unavailable" || !current) && <p className="muted">Вернитесь к скиллам и откройте исходник снова.</p>}
      {viewedSource !== undefined && <>
        <pre className="skill-script-source" tabIndex={0} role="region" aria-label="Исходный код"><code>{viewedSource}</code></pre>
        <p className="muted">Разрешение действует для этой версии. Вызов принимает и возвращает JSON в изолированной среде.</p>
      </>}
      <div className="settings-actions">
        {viewedSource !== undefined && !current?.approved && <button className="button primary" disabled={Boolean(state.activity)} onClick={grant}>Разрешить запуск</button>}
        <button className="button" disabled={Boolean(state.activity)} onClick={backToSkills}>К списку скиллов</button>
      </div>
    </section>
  );
}

export function Skills({ state }: { state: ConsoleState }) {
  const [preview, setPreview] = useState<SkillImportPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [inspected, setInspected] = useState<ScriptSnapshot>();
  const folderButton = useRef<HTMLButtonElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const busy = scanning || Boolean(state.activity);

  useEffect(() => { if (preview) previewHeading.current?.focus(); }, [preview]);

  function discard() {
    setPreview(undefined);
    setSelected([]);
    requestAnimationFrame(() => folderButton.current?.focus());
  }

  async function chooseFolder() {
    if (!state.bridge || busy) return;
    setScanning(true);
    state.setNotice(undefined);
    try {
      const found = await state.bridge.previewSkillImport();
      if (found) {
        setSelected(found.candidates.filter(skill => !skill.installed).map(skill => skill.name));
        setPreview(found);
      } else {
        requestAnimationFrame(() => folderButton.current?.focus());
      }
    } catch (reason) {
      state.report(reason);
      requestAnimationFrame(() => folderButton.current?.focus());
    } finally {
      setScanning(false);
    }
  }

  if (inspected) return <SkillScriptPreview state={state} snapshot={inspected} close={() => {
    const id = scriptButtonId(inspected.name, inspected.path);
    setInspected(undefined);
    requestAnimationFrame(() => (document.getElementById(id) ?? folderButton.current)?.focus());
  }} />;

  if (preview) return (
    <section className="settings-section skill-import-preview">
      <h3 ref={previewHeading} tabIndex={-1}>Скиллы в папке</h3>
      {preview.candidates.length > 0 ? <>
        <p className="muted">Выберите пакеты для импорта. Уже установленные скиллы обновляются по вашему выбору.</p>
        <ul className="skill-import-list" aria-label="Скиллы для импорта">
          {preview.candidates.map((skill, index) => {
            const detailsId = `skill-import-details-${index}`;
            return <li key={skill.name}>
              <label className="skill-import-choice">
                <input type="checkbox" aria-label={skill.name} aria-describedby={detailsId} disabled={busy}
                  checked={selected.includes(skill.name)} onChange={event => {
                    const checked = event.target.checked;
                    setSelected(current => checked ? [...current, skill.name] : current.filter(name => name !== skill.name));
                  }} />
                <span className="skill-import-detail" id={detailsId}>
                  <span className="skill-import-title">
                    <strong className="mono">{skill.name}</strong>
                    <span className="skill-import-kind"><span aria-hidden="true" className="literal mono">{skill.installed ? "[~]" : "[+]"}</span>
                      <span>{skill.installed ? "Обновление" : "Новый"}</span></span>
                  </span>
                  <span className="skill-import-description">{skill.description}</span>
                  <span className="skill-import-meta muted">
                    {skill.references > 0 && <span>Справочные файлы · {skill.references}</span>}
                    {!!skill.runnableScripts && <span>JS-помощники · {skill.runnableScripts}</span>}
                    {skill.hasScripts && !skill.runnableScripts && <span>Скрипты без поддержки запуска</span>}
                  </span>
                </span>
              </label>
            </li>;
          })}
        </ul>
      </> : <p className="empty-row">В папке нет скиллов, доступных для импорта.</p>}
      {preview.candidates.some(skill => skill.runnableScripts) && <p className="muted">Запуск JS-помощника можно разрешить после просмотра исходника.</p>}
      {preview.candidates.some(skill => skill.hasScripts) && <p className="muted">Неподдерживаемые скрипты остаются в папке.</p>}
      {(preview.skipped > 0 || preview.limited) && <div className="skill-import-notice mono">
        <span className="literal" aria-hidden="true">[!]</span>
        <div>
          {preview.skipped > 0 && <p>Пропущено · {preview.skipped}</p>}
          {preview.limited && <p>Достигнут лимит поиска. Для остальных скиллов выберите более узкую папку.</p>}
        </div>
      </div>}
      <div className="settings-actions skill-import-actions">
        <button className="button primary" disabled={busy || selected.length === 0} onClick={() => void state.setExtension(async api => {
          const result = await api.applySkillImport(preview.id, selected);
          discard();
          return result;
        })}>Импортировать ({selected.length})</button>
        <button className="text-button" disabled={busy} onClick={discard}>Отменить импорт</button>
      </div>
    </section>
  );

  return (
    <section className="settings-section">
      <p className="muted">Импортируйте инструкции из SKILL.md, затем выберите скиллы для запроса.</p>
      <div className="settings-actions">
        <button className="button primary" ref={folderButton} disabled={!state.bridge || busy} onClick={() => void chooseFolder()}>
          <span className="mono" aria-hidden="true">[&gt;]</span> Выбрать папку</button>
        <button className="button" disabled={!state.bridge || busy} onClick={() => state.setExtension(api => api.importSkill())}>
          <span className="mono literal" aria-hidden="true">[+]</span> Импортировать SKILL.md</button>
      </div>
      {scanning && <p className="muted" role="status">Ищу скиллы в папке…</p>}
      {state.extensions.skills.length === 0 && <p className="empty-row">Подключённых скиллов пока нет.</p>}
      <div className="settings-list">
        {state.extensions.skills.map(skill => (
          <section className="settings-item" key={skill.name}>
            <div className="settings-item-heading"><span className="literal mono" aria-hidden="true">/</span><h3>{skill.name}</h3>
              <button className="text-button danger-text" disabled={busy}
                onClick={() => state.setExtension(api => api.deleteSkill(skill.name))}>Удалить</button>
            </div>
            <p>{skill.description}</p>
            <label className="check"><input type="checkbox" checked={skill.enabled} disabled={busy}
              onChange={event => state.setExtension(api => api.setSkill(skill.name, event.target.checked))} /> Включить скилл</label>
            {!!skill.scripts?.length && <ul className="skill-script-list" aria-label={`JS-помощники ${skill.name}`}>
              {skill.scripts.map(script => <li className="skill-script-row" key={script.path}>
                <div className="skill-script-title">
                  <code>{script.path}</code>
                  <span className="muted"><span className="literal mono" aria-hidden="true">{script.approved ? "[+]" : "[ ]"}</span>
                    <span>{script.approved ? "Запуск разрешён" : "Запуск запрещён"}</span></span>
                </div>
                <div className="skill-script-actions">
                  <button type="button" className="text-button" id={scriptButtonId(skill.name, script.path)} disabled={busy}
                    aria-label={`Посмотреть исходник ${script.path}`} onClick={() => {
                      state.setNotice(undefined);
                      setInspected({ name: skill.name, path: script.path, digest: script.digest });
                    }}>Исходник</button>
                  {script.approved && <button type="button" className="text-button danger-text" disabled={busy}
                    aria-label={`Отозвать разрешение ${script.path}`}
                    onClick={() => state.setExtension(api => api.setSkillScript(skill.name, script.path, script.digest, false))}>Отозвать</button>}
                </div>
              </li>)}
            </ul>}
          </section>
        ))}
      </div>
    </section>
  );
}

function credentialStatus(credential: McpCredentialInfo) {
  if (credential.type === "oauth") return "Доступ OAuth сохранён";
  return credential.type === "bearer" ? "Токен сохранён" : `Переменная ${credential.name} сохранена`;
}

function McpForm({ initial, recover, save, busy, close }: {
  initial?: McpInfo; recover?: boolean; save(config: McpConfig, credential?: McpCredential | null): void; busy: boolean; close(): void;
}) {
  const [type, setType] = useState(initial?.transport.type ?? "stdio");
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [url, setUrl] = useState(initial?.transport.type === "http" ? initial.transport.url : "");
  const [command, setCommand] = useState(initial?.transport.type === "stdio" ? initial.transport.command : "");
  const [args, setArgs] = useState(initial?.transport.type === "stdio" ? initial.transport.args.join("\n") : "");
  const [expanded, setExpanded] = useState(Boolean(recover));
  const [action, setAction] = useState(recover ? "replace" : "keep");
  const [endpointError, setEndpointError] = useState<string>();
  const secret = useRef<HTMLInputElement>(null);
  const endpoint = useRef<HTMLInputElement>(null);
  const transport: McpConfig["transport"] = type === "stdio"
    ? { type, command: command.trim(), args: args.split(/\r?\n/).map(arg => arg.trim()).filter(Boolean) }
    : { type, url: url.trim() };
  const previous = initial?.transport;
  const sameTarget = transport.type === "http"
    ? previous?.type === "http" && previous.url === transport.url
    : previous?.type === "stdio" && previous.command === transport.command &&
      previous.args.length === transport.args.length && previous.args.every((arg, index) => arg === transport.args[index]);
  const saved = sameTarget ? initial?.credential : undefined;
  const replace = expanded && (!saved || action === "replace");
  const remove = expanded && Boolean(saved) && action === "remove";

  useEffect(() => { if (recover) secret.current?.focus(); }, [recover]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (name: string) => String(data.get(name) ?? "").trim();
    let credential: McpCredential | null | undefined;
    if (replace && secret.current) {
      if (transport.type === "http") {
        const parsed = URL.parse(transport.url);
        if (!parsed || !isMcpCredentialEndpoint(parsed)) {
          setEndpointError("Для токена MCP укажите HTTPS или локальный адрес без учётных данных и фрагмента.");
          endpoint.current?.focus();
          return;
        }
        credential = { type: "bearer", token: secret.current.value.trim() };
      } else {
        credential = { type: "env", name: value("credential-name"), value: secret.current.value };
      }
      secret.current.value = "";
    } else if (remove) {
      credential = null;
    }
    save({ id: initial?.id ?? crypto.randomUUID(), name: value("name"), transport, enabled: data.has("enabled") }, credential);
  }
  return (
    <form className="settings-form" onSubmit={submit}>
      <h3>{initial ? "Настроить сервер" : "Подключить сервер"}</h3>
      <label>Имя<input name="name" autoComplete="off" defaultValue={initial?.name} required maxLength={70} /></label>
      <label>Транспорт<select aria-label="Транспорт" value={type} onChange={event => {
        setType(event.target.value === "http" ? "http" : "stdio");
        setExpanded(false); setAction("keep"); setEndpointError(undefined);
      }}>
        <option value="stdio">stdio · локальный процесс</option><option value="http">Streamable HTTP</option>
      </select></label>
      {type === "stdio" ? <>
        <label>Команда<input autoComplete="off" required placeholder="/usr/local/bin/uvx"
          value={command} onChange={event => setCommand(event.target.value)} /></label>
        <label>Аргументы · один на строку<textarea aria-label="Аргументы · один на строку" rows={3}
          value={args} onChange={event => setArgs(event.target.value)} /></label>
      </> : <label>Адрес<input ref={endpoint} type="url" autoComplete="off" placeholder="https://example.org/mcp" required
        aria-invalid={Boolean(endpointError)} aria-describedby={endpointError ? "mcp-endpoint-error" : undefined}
        value={url} onChange={event => { setUrl(event.target.value); setEndpointError(undefined); }} /></label>}
      {endpointError && <p className="notice" role="alert" id="mcp-endpoint-error">{endpointError}</p>}
      <label className="check"><input type="checkbox" name="enabled" checked={enabled} onChange={event => setEnabled(event.target.checked)}
        aria-describedby={type === "stdio" ? "stdio-permission" : undefined} /> Включить подключение</label>
      {type === "stdio" && <p className="muted" id="stdio-permission">При включении Orbit запускает команду с правами вашего пользователя macOS.</p>}
      <div className="mcp-credentials">
        <div className="mcp-credentials-heading">
          <button type="button" className="text-button" aria-expanded={expanded} aria-controls="mcp-credential-fields" onClick={() => {
            setExpanded(!expanded); setAction("keep"); setEndpointError(undefined);
          }}><span className="literal mono" aria-hidden="true">{expanded ? "[-]" : "[+]"}</span> Данные доступа</button>
          {saved && <span className="muted">{credentialStatus(saved)}</span>}
        </div>
        {initial?.credential && !saved && <p className="muted">При смене адреса, команды или аргументов прежние данные доступа будут удалены.</p>}
        <div id="mcp-credential-fields" className="mcp-credential-fields" hidden={!expanded}>
          {expanded && <>
            {saved && <label>Действие с данными доступа<select aria-label="Действие с данными доступа" value={action}
              onChange={event => { setAction(event.target.value); setEndpointError(undefined); }}>
              <option value="keep">Оставить сохранённые</option>
              <option value="replace">{saved.type === "oauth" ? "Заменить на токен Bearer" : "Заменить"}</option><option value="remove">Удалить</option>
            </select></label>}
            {replace && (type === "http" ? <label>Токен Bearer<input ref={secret} type="password" autoComplete="new-password" required
                maxLength={mcpBearerMaxLength} spellCheck={false} aria-describedby="mcp-credential-hint" /></label>
              : <>
                <label>Имя переменной<input name="credential-name" placeholder="GITHUB_PERSONAL_ACCESS_TOKEN" autoComplete="off"
                  defaultValue={saved?.type === "env" ? saved.name : undefined} required maxLength={mcpEnvNameMaxLength}
                  pattern={mcpEnvNamePattern.source} spellCheck={false} aria-describedby="mcp-env-name-hint" /></label>
                <p className="muted" id="mcp-env-name-hint">Заглавные латинские буквы. Окончание TOKEN, API_KEY, SECRET, PASSWORD или PAT.</p>
                <label>Значение переменной<input ref={secret} type="password" autoComplete="new-password" required
                  maxLength={mcpEnvValueMaxLength} spellCheck={false} aria-describedby="mcp-credential-hint" /></label>
              </>)}
            {replace && <p className="muted" id="mcp-credential-hint">{type === "http"
              ? "Токен используется для HTTPS или локального адреса."
              : "Orbit передаст значение в окружение локального процесса."}</p>}
          </>}
        </div>
      </div>
      <div className="settings-actions"><button className="button primary" type="submit" disabled={busy}>
        {enabled ? (type === "stdio" ? "Сохранить и запустить" : "Сохранить и подключить") : "Сохранить"}
      </button>
        <button className="text-button" type="button" onClick={close}>Отмена</button></div>
    </form>
  );
}

type OAuthAttempt = { cancellation?: Promise<void>; disposed: boolean };

function McpOAuth({ server, state, useToken }: { server: McpInfo; state: ConsoleState; useToken(): void }) {
  const { bridge } = state;
  const { id } = server;
  const busy = Boolean(state.activity);
  const [phase, setPhase] = useState<"idle" | "waiting" | "cancelling" | "cancelled">("idle");
  const [expanded, setExpanded] = useState(false);
  const [clientId, setClientId] = useState("");
  const pending = useRef<OAuthAttempt>(null);
  const startButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const clientInput = useRef<HTMLInputElement>(null);
  const clientFields = useId();
  const oauthSaved = server.credential?.type === "oauth";
  const authRequired = server.errorCode === "auth_required";

  useEffect(() => () => {
    const attempt = pending.current;
    if (!attempt) return;
    attempt.disposed = true;
    attempt.cancellation ??= bridge?.cancelMcpOAuth(id).catch(() => undefined);
  }, [bridge, id]);

  useEffect(() => {
    if (phase === "waiting") cancelButton.current?.focus();
    if (phase === "cancelled" && !busy) startButton.current?.focus();
  }, [phase, busy]);

  useEffect(() => { if (expanded) clientInput.current?.focus(); }, [expanded]);

  function authorize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !server.enabled) return;
    void state.setExtension(async api => {
      const attempt: OAuthAttempt = { disposed: false };
      pending.current = attempt;
      setPhase("waiting");
      let cancelled = false;
      try {
        return await api.connectMcpOAuth(id, expanded ? clientId.trim() || undefined : undefined);
      } catch (reason) {
        if (!attempt.disposed) {
          cancelled = Boolean(await attempt.cancellation?.then(() => true, () => false));
          if (!cancelled) throw reason;
        }
        return state.extensions;
      } finally {
        await attempt.cancellation?.catch(() => undefined);
        pending.current = null;
        if (!attempt.disposed) setPhase(cancelled ? "cancelled" : "idle");
      }
    });
  }

  async function cancel() {
    const attempt = pending.current;
    if (!bridge || !attempt || attempt.cancellation) return;
    attempt.cancellation = bridge.cancelMcpOAuth(id);
    setPhase("cancelling");
    try { await attempt.cancellation; }
    catch (reason) {
      if (attempt.disposed || pending.current !== attempt) return;
      attempt.cancellation = undefined;
      setPhase("waiting");
      state.report(reason);
    }
  }

  if (phase === "waiting" || phase === "cancelling") return (
    <div className="mcp-oauth mcp-oauth-actions">
      <p role="status"><span className="literal mono" aria-hidden="true">[~]</span>
        {phase === "waiting" ? "Ожидаю входа в браузере…" : "Отменяю авторизацию…"}</p>
      <button className="button" type="button" ref={cancelButton} disabled={phase === "cancelling"}
        onClick={() => void cancel()}>Отменить авторизацию</button>
    </div>
  );

  return <>
    {authRequired ? <div className="mcp-auth-recovery">
      <p className="notice" role="status">{oauthSaved ? "Требуется повторный вход через браузер."
        : server.credential ? "Сервер отклонил токен." : "Сервер требует авторизацию."}</p>
      <button className="button" disabled={busy} onClick={useToken}>{oauthSaved ? "Ввести токен Bearer"
        : server.credential ? "Заменить токен" : "Добавить токен"}</button>
    </div> : server.error && <p className="notice" role="status">{server.error}</p>}
    {server.enabled && <form className="mcp-oauth settings-form" onSubmit={authorize}>
      <div className="mcp-oauth-actions">
        <button className="button" type="submit" ref={startButton} disabled={busy}>{oauthSaved ? "Войти снова" : "Войти через браузер"}</button>
        <button className="text-button" type="button" disabled={busy} aria-expanded={expanded} aria-controls={clientFields}
          onClick={() => setExpanded(!expanded)}><span className="literal mono" aria-hidden="true">{expanded ? "[-]" : "[+]"}</span> Client ID</button>
      </div>
      <div className="mcp-oauth-client" id={clientFields} hidden={!expanded}>
        <label>Публичный Client ID<input value={clientId} onChange={event => setClientId(event.target.value)} ref={clientInput}
          aria-describedby={`${clientFields}-help`} autoComplete="off" spellCheck={false} disabled={busy} /></label>
        <p className="muted" id={`${clientFields}-help`}>Укажите, если сервер требует заранее зарегистрированный OAuth-клиент.</p>
      </div>
      {phase === "cancelled" && <p className="muted" role="status"><span className="literal mono" aria-hidden="true">[-]</span><span>Вход отменён.</span></p>}
    </form>}
  </>;
}

function Server({ server, state, edit }: { server: McpInfo; state: ConsoleState; edit(recover?: boolean): void }) {
  const busy = Boolean(state.activity);
  return (
    <section className="settings-item">
      <div className="settings-item-heading"><span className="literal mono" aria-hidden="true">{server.connected ? "[+]" : "[·]"}</span><h3>{server.name}</h3>
        <button className="text-button" disabled={busy} onClick={() => edit()}>Править</button>
        <button className="text-button danger-text" disabled={busy} onClick={() => state.setExtension(api => api.deleteMcp(server.id))}>Удалить</button>
      </div>
      <p className="mono">{server.transport.type === "http" ? server.transport.url : [server.transport.command, ...server.transport.args].join(" ")}</p>
      {server.credential && <p className="mcp-saved"><span className="literal mono" aria-hidden="true">[+]</span> <span>{credentialStatus(server.credential)}</span></p>}
      <label className="check"><input type="checkbox" checked={server.enabled} disabled={busy}
        onChange={event => {
          const { id, name, transport } = server;
          void state.setExtension(api => api.saveMcp({ id, name, transport, enabled: event.target.checked }));
        }} /> {server.connected ? "Подключён" : "Включить сервер"}</label>
      {server.transport.type === "http" ? <McpOAuth server={server} state={state} useToken={() => edit(true)} />
        : server.error && <p className="notice" role="status">{server.error}</p>}
      <div className="tool-list" aria-label={`Инструменты ${server.name}`}>
        {server.tools.map(tool => (
          <label className="tool-choice" key={tool.name}><input type="checkbox" checked={tool.enabled} disabled={busy || !server.enabled}
            onChange={event => state.setExtension(api => api.setMcpTool(server.id, tool.name, event.target.checked))} />
            <span><strong className="mono">{tool.name}</strong>{tool.description && <small>{tool.description}</small>}</span>
          </label>
        ))}
      </div>
    </section>
  );
}

export function Mcp({ state }: { state: ConsoleState }) {
  const [editing, setEditing] = useState<{ server?: McpInfo; recover?: boolean }>();
  const { activity, checkingMcpConnections } = state;
  return (
    <section className="settings-section">
      {editing
        ? <McpForm initial={editing.server} recover={editing.recover}
          busy={Boolean(state.activity)} close={() => setEditing(undefined)}
          save={(config, credential) => void state.setExtension(async api => {
            const result = await api.saveMcp(config, credential);
            setEditing(undefined);
            return result;
          })} />
        : <>
          <div className="settings-actions">
            <button type="button" className="button primary" disabled={!state.bridge || Boolean(activity)}
              onClick={() => setEditing({})}>+ Подключить MCP</button>
            <button type="button" className="button" disabled={!state.bridge || !state.session?.authenticated || Boolean(activity)}
              onClick={() => void state.refreshMcpConnections()}>Проверить подключения</button>
          </div>
          {checkingMcpConnections && <p className="muted" role="status">{activity}</p>}
          {state.extensions.servers.length === 0 && <p className="empty-row">Подключённых серверов пока нет.</p>}
          <div className="settings-list" aria-busy={checkingMcpConnections}>{state.extensions.servers.map(server => <Server key={server.id} server={server} state={state}
            edit={recover => setEditing({ server, recover })} />)}</div>
        </>}
    </section>
  );
}

const layoutPromptMax = 1800;

export function LayoutEditor({ state, model, initialPrompt = "", close }: {
  state: ConsoleState; model: string; initialPrompt?: string; close(): void;
}) {
  const { bridge } = state;
  const [prompt, setPrompt] = useState(initialPrompt);
  const [thinking, setThinking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const pending = useRef<{ closed: boolean; cancelRequested: boolean }>(null);
  const oversized = prompt.length > layoutPromptMax;

  useLayoutEffect(() => () => {
    const request = pending.current;
    if (!request) return;
    request.closed = true;
    if (!request.cancelRequested) void bridge?.cancelLayoutProposal().catch(() => undefined);
  }, [bridge]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!bridge || pending.current || !model || !prompt.trim() || oversized) return;
    const request = { closed: false, cancelRequested: false };
    pending.current = request;
    const shouldPresent = () => !request.closed && !request.cancelRequested;
    setThinking(true);
    try { await state.proposeLayout(prompt.trim(), model, shouldPresent); if (shouldPresent()) close(); }
    catch { /* The workspace displays the provider error. */ }
    finally {
      pending.current = null;
      if (!request.closed) { setThinking(false); setCancelling(false); }
    }
  }
  async function cancel() {
    const request = pending.current;
    if (!request || request.cancelRequested) return;
    request.cancelRequested = true;
    setCancelling(true);
    try { await state.cancelLayoutProposal(); }
    catch {
      if (request.closed || pending.current !== request) return;
      request.cancelRequested = false;
      setCancelling(false);
    }
  }
  return (
    <section className="settings-section">
      <p className="muted">Опишите расположение панелей, оформление текста или новый ASCII-рисунок. Агент покажет изменения в текущем диалоге.</p>
      <form className="settings-form" onSubmit={submit}>
        <label htmlFor="layout-prompt">Как изменить интерфейс</label>
        <textarea id="layout-prompt" rows={4} maxLength={layoutPromptMax} value={prompt} onChange={event => setPrompt(event.target.value)}
          aria-invalid={oversized || undefined} aria-describedby={oversized ? "layout-prompt-length" : undefined}
          placeholder="Нарисуй радиотелескоп из ASCII. Поставь карту сверху, а источники оставь справа." />
        {oversized && <p id="layout-prompt-length" className="notice" role="alert">Сократите описание до {layoutPromptMax} символов.</p>}
        <div className="layout-request-actions">
          <button className="button primary" type="submit" disabled={thinking || !model || !prompt.trim() || oversized}>
            {thinking ? "Готовлю черновик…" : "Подготовить черновик"}</button>
          {thinking && <button className="button" type="button" aria-label="Отменить создание черновика"
            disabled={cancelling} onClick={() => void cancel()}>{cancelling ? "Отменяю…" : "Отменить"}</button>}
        </div>
      </form>
      <div className="settings-actions layout-history">
        <button className="button" disabled={thinking || !state.layout.canUndo || Boolean(state.activity)} onClick={() => state.changeLayout("undo")}>Отменить</button>
        <button className="button" disabled={thinking || !state.layout.canRedo || Boolean(state.activity)} onClick={() => state.changeLayout("redo")}>Повторить</button>
        <button className="text-button" disabled={thinking || Boolean(state.activity)} onClick={() => state.changeLayout("reset")}>Сбросить вид</button>
      </div>
      <p className="mono muted">REV {state.layout.active.rev} / {state.layout.active.label}</p>
      {state.layout.active.layout.signalArt && <p className="mono muted">ASCII · {state.layout.active.layout.signalArt.title}</p>}
    </section>
  );
}
