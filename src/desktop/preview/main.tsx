import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { CanvasDraftRef, CanvasTab } from "../../shared/canvas.js";
import type { ChatMessage, DocumentInfo, Source } from "../../shared/contracts.js";
import { defaultLayout, defaultNavigation, type DesktopRetry, type LayoutBuiltinPanel, type LayoutComponentKind, type LayoutNavigationItem, type LayoutNavigationTarget, type LayoutPanel, type LayoutWidget } from "../../shared/desktop.js";
import { AnimatedBackground, AppearanceEditor, CanvasSurface, canvasAppearanceStyle } from "./CanvasView.js";
import { ComponentLibrary } from "./ComponentLibrary.js";
import { ChatHistory } from "./ChatHistory.js";
import { Account, LayoutEditor, Mcp, Panel, ProjectEditReview, ProjectFolder, Skills, type ControlPanel } from "./Controls.js";
import { CustomPanel } from "./CustomPanel.js";
import { Dock, dockPositions, type DockPosition } from "./Dock.js";
import { NavigationRail } from "./NavigationRail.js";
import { PortfolioRefresh } from "./PortfolioRefresh.js";
import { ReplyActivity } from "./ReplyActivity.js";
import { RunTrace } from "./RunTrace.js";
import { Signal, type SignalPhase } from "./Signal.js";
import { Transcript } from "./Transcript.js";
import { useConsole, type ConsoleState } from "./useConsole.js";
import { SettingsScreen, type SettingsSection } from "./WorkspaceScreens.js";
import "./style.css";

type Command = { name: string; label: string; action(): void };
type Inspection = { chatId: string; replyId?: string; source?: Source };
type Screen = "chat" | "settings" | "canvas";
const canvasTarget = (tab: CanvasTab) => `custom:canvas-${tab.id}` as const;
const sameCanvasContent = (left: CanvasTab, right: CanvasTab) =>
  left.id === right.id && left.stateVersion === right.stateVersion && left.html === right.html && left.css === right.css && left.js === right.js;

const settingsActions = [
  { panel: "components", mark: "[+]", title: "Библиотека компонентов" },
  { panel: "layout", mark: "[~]", title: "Изменить интерфейс" },
  { panel: "account", mark: "[o]", title: "Подключение ChatGPT" },
  { panel: "skills", mark: "[/]", title: "Скиллы" },
  { panel: "mcp", mark: "[::]", title: "MCP-серверы" },
  { panel: "portfolio", mark: "[↻]", title: "Автообновление" },
] as const satisfies readonly { panel: SettingsSection; mark: string; title: string }[];

function isSettingsSection(value: ControlPanel | undefined): value is SettingsSection {
  return settingsActions.some(action => action.panel === value);
}

function layoutRequest(draft: string) {
  const command = /^\/layout(?:\s+([\s\S]+))?$/iu.exec(draft.trim());
  return command ? command[1] ?? "" : undefined;
}

const sourceKey = (source: Source) => source.type === "web" ? JSON.stringify([source.url, source.id]) : JSON.stringify([source.documentId, source.location, source.id]);
const sourceName = (source: Source) => source.type === "web" ? source.title : source.name;
const sourceLocation = (source: Source) => source.type === "web" ? URL.parse(source.url)?.hostname ?? "Веб" : source.location;

function SourceBody({ source, open, focusRef }: {
  source: Source; open(url: string): void; focusRef?: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="source-body" ref={focusRef} tabIndex={focusRef ? -1 : undefined}
      role={focusRef ? "region" : undefined} aria-label={focusRef ? sourceName(source) : undefined}>
      <strong>{sourceName(source)}</strong>
      <span className="mono muted">{sourceLocation(source)}</span>
      {source.type === "document"
        ? <p>{source.excerpt}</p>
        : <button className="text-button" onClick={() => open(source.url)}>Открыть источник ↗</button>}
    </div>
  );
}

function Sources({ sources, selected, inspect, open, detail }: {
  sources: Source[]; selected?: Source; inspect(source: Source): void; open(url: string): void; detail?: React.RefObject<HTMLDivElement | null>;
}) {
  useEffect(() => {
    detail?.current?.scrollIntoView({ block: "nearest" });
  }, [selected, detail]);
  return (
    <>
      {!sources.length && (!selected || !detail) && <p className="empty-row">Источники появятся после поиска.</p>}
      {sources.length > 0 && <ul className="source-list">
        {sources.map((source, index) => <li key={sourceKey(source)}>
          <button type="button" aria-pressed={Boolean(selected && sourceKey(selected) === sourceKey(source))} onClick={() => inspect(source)}>
            <span className="literal mono" aria-hidden="true">[{String(index + 1).padStart(2, "0")}]</span><span>{sourceName(source)}</span>
          </button>
        </li>)}
      </ul>}
      {selected && detail && <SourceBody source={selected} open={open} focusRef={detail} />}
    </>
  );
}

function SignalEvidence({ sources, selectedKey, origin, inspect }: {
  sources: Source[]; selectedKey?: string; origin?: string; inspect(source: Source): void;
}) {
  if (!sources.length) return null;
  return <div className="signal-evidence" role="group" aria-label="Источники на ASCII-карте">
    {origin && <span className="signal-evidence-origin mono">{origin}</span>}
    {sources.map(source => <button key={sourceKey(source)} type="button" className="text-button mono"
      aria-label={`Открыть источник ${source.id} ${sourceName(source)}`} aria-pressed={sourceKey(source) === selectedKey}
      title={`${sourceName(source)} · ${sourceLocation(source)}`} onClick={() => inspect(source)}>[{source.id}]</button>)}
  </div>;
}

function Sessions({ state, newChat, showPanel, openChat }: {
  state: ConsoleState; newChat(): void; showPanel(panel: ControlPanel): void; openChat(id: string): void;
}) {
  return (
    <div className="sessions">
      <button className="new-session button" onClick={newChat}><span className="mono literal" aria-hidden="true">[+]</span> Новый диалог</button>
      <nav className="session-list" aria-label="Сессии">
        {state.chats.map(chat => (
          <button key={chat.id} aria-current={state.chat?.id === chat.id ? "page" : undefined} onClick={() => openChat(chat.id)}>
            <span className="mono rail-index" aria-hidden="true">{state.chat?.id === chat.id ? ">" : "."}</span><span>{chat.title || "Новый диалог"}</span>
          </button>
        ))}
        {!state.chats.length && <p className="empty-row">Диалогов пока нет</p>}
      </nav>
      <div className="rail-utilities">
        <button onClick={() => showPanel("skills")}><code>/skills</code><span>Скиллы</span></button>
        <button onClick={() => showPanel("mcp")}><code>/mcp</code><span>Подключения</span></button>
        <button onClick={() => showPanel("layout")}><code>/layout</code><span>Оформление</span></button>
      </div>
    </div>
  );
}

function AttachmentList({ documents }: { documents: DocumentInfo[] }) {
  return <ul className="attachments" aria-label="Вложения">
    {documents.map(doc => <li key={doc.id}><span aria-hidden="true">[+]</span> {doc.name}</li>)}
  </ul>;
}

function Composer({ state, model, modelControl, input, web, setWeb, chosen, setChosen, commands, onSend, showPanel, showAttachments }: {
  state: ConsoleState; model: string; input: React.RefObject<HTMLTextAreaElement | null>; web: boolean;
  modelControl: ReactNode;
  setWeb(value: boolean): void; chosen: string[]; setChosen(value: string[]): void;
  commands: Command[]; onSend(): void; showPanel(panel: ControlPanel): void; showAttachments: boolean;
}) {
  const available = state.extensions.skills.filter(skill => skill.enabled);
  const commandMode = /^\/[a-z]*$/i.test(state.draft);
  const skillMode = /^\$[a-z0-9-]*$/u.test(state.draft);
  const hits = commandMode ? commands.filter(command => command.name.startsWith(state.draft))
    : skillMode ? available.filter(({ name }) => `$${name}`.startsWith(state.draft)).slice(0, 8).map(({ name, description }) => ({
      name: `$${name}`,
      label: description.slice(0, 100),
      action() {
        if (!chosen.includes(name)) setChosen([...chosen, name]);
        input.current?.focus();
      },
    })) : [];
  const barePrefix = state.draft === "/" || state.draft === "$";
  const editingLayout = layoutRequest(state.draft) !== undefined;
  const sendEnabled = editingLayout || Boolean(model && state.draft.trim() && !barePrefix && !state.activity && !state.running);
  const projectFolder = state.chat?.projectFolder;
  const projectEdits = state.chat?.projectEdits?.length ?? 0;
  const folderUnavailable = !state.bridge || !state.session?.planEnabled || state.running || Boolean(state.activity);
  function handleKey(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    if (editingLayout) {
      event.preventDefault();
      onSend();
    } else if (hits.length && !barePrefix) {
      event.preventDefault();
      (hits.find(item => item.name === state.draft) ?? hits[0]).action();
      state.setDraft("");
    } else if (model) {
      event.preventDefault();
      onSend();
    }
  }
  return (
    <form className="composer" data-testid="harness-composer" aria-label="Сообщение агенту" onSubmit={(event: FormEvent) => { event.preventDefault(); onSend(); }}>
      {(projectFolder || projectEdits > 0) && <div className="project-context">
        {projectFolder && <div className="project-folder" role="group" aria-label="Подключённая рабочая папка" data-testid="project-folder">
          <span className="mono literal" aria-hidden="true">[d]</span>
          <span className="project-folder-name" title={projectFolder.name}>{projectFolder.name}</span>
          <button type="button" className="text-button mono" aria-label="Отключить рабочую папку" title="Отключить рабочую папку"
            disabled={folderUnavailable} onClick={state.clearProjectFolder}>[x]</button>
        </div>}
        {projectEdits > 0 && <button type="button" className="button project-review-trigger" aria-haspopup="dialog" data-testid="project-edits-trigger"
          onClick={() => { state.setNotice(undefined); showPanel("project-edits"); }}>
          <span className="mono literal" aria-hidden="true">[~]</span> Правки проекта ({projectEdits})</button>}
      </div>}
      {showAttachments && state.chat && state.chat.documents.length > 0 && <AttachmentList documents={state.chat.documents} />}
      {hits.length > 0 && (
        <div className="command-suggestions" aria-label="Подсказки команд">
          {hits.map(command => <button className="command-row" key={command.name} type="button" onClick={() => { state.setDraft(""); command.action(); }}>
            <code>{command.name}</code><span>{command.label}</span>
          </button>)}
        </div>
      )}
      <div className="composer-entry">
        <span className="prompt-mark mono" aria-hidden="true">&gt;_</span>
        <textarea ref={input} aria-label="Запрос агенту" value={state.draft} maxLength={12000} rows={2}
          onChange={event => state.setDraft(event.target.value)} onKeyDown={handleKey}
          placeholder={model ? "Спросите Orbit…" : "Можно подготовить черновик"} />
      </div>
      <div className="composer-toolbar">
        <div className="composer-tools">
          <button type="button" className="text-button" disabled={!state.session?.planEnabled || Boolean(state.activity)} onClick={state.attach}>
            <span className="mono literal" aria-hidden="true">+</span> Файл
          </button>
          <button type="button" className="text-button" aria-label="Рабочая папка" aria-haspopup="dialog"
            disabled={folderUnavailable} onClick={() => showPanel("project")}>
            <span className="mono literal" aria-hidden="true">[d]</span> Папка
          </button>
          <button type="button" className="text-button toggle-button" aria-pressed={web} onClick={() => setWeb(!web)}>
            <span className="mono literal" aria-hidden="true">{web ? "[x]" : "[ ]"}</span> Веб
          </button>
          {available.length ? (
            <details className="skill-popover">
              <summary><span className="mono literal" aria-hidden="true">/</span> Скиллы {chosen.length ? `(${chosen.length})` : ""}</summary>
              <div className="skill-popover-list">
                {available.map(skill => (
                  <label key={skill.name}><input type="checkbox" checked={chosen.includes(skill.name)}
                    onChange={event => setChosen(event.target.checked ? [...chosen, skill.name] : chosen.filter(name => name !== skill.name))} /> {skill.name}</label>
                ))}
              </div>
            </details>
          ) : <button type="button" className="text-button" onClick={() => showPanel("skills")}><span className="mono literal" aria-hidden="true">/</span> Скиллы</button>}
          {state.running && editingLayout && <button className="text-button" type="button" onClick={onSend}>Оформление</button>}
        </div>
        <div className="composer-submit">
          {modelControl}
          {state.running
            ? <button className="button stop" type="button" onClick={event => {
              // The terminal event can replace Stop with Send before the click dispatch ends.
              event.preventDefault();
              state.cancel();
            }}><span aria-hidden="true">[#]</span> Остановить</button>
            : <button className="button primary" type="submit" disabled={!sendEnabled}>{editingLayout ? "Оформление" : "Отправить"} <span className="mono" aria-hidden="true">[&gt;]</span></button>}
        </div>
      </div>
    </form>
  );
}

function RetryAttempt({ context, state, prompt, focusPrompt }: {
  context?: DesktopRetry; state: ConsoleState; prompt?: string; focusPrompt(): void;
}) {
  const { settings, error } = context ?? {};
  const savedModel = state.models.find(model => model.slug === settings?.model);
  const savedCanvas = state.canvas?.design.tabs.find(tab => tab.id === settings?.canvasTabId && !tab.legacyPanel && !tab.nativeComponent);
  const missingCanvas = Boolean(settings?.canvasTabId && state.canvas && !savedCanvas);
  const changedCanvas = Boolean(savedCanvas && settings?.canvasStateVersion !== undefined && savedCanvas.stateVersion !== settings.canvasStateVersion);
  const canvasPending = Boolean(settings?.canvasTabId && !state.canvas);
  const hasPlan = state.session?.planEnabled;
  const busy = Boolean(state.chat?.activeRunId || state.activity);
  const useSavedAttempt = Boolean(settings && (!hasPlan || savedModel) && !missingCanvas && !changedCanvas);

  return (
    <div className="message-retry">
      {error?.message && <p className="message-retry-error">{error.message}</p>}
      {settings && <div className="message-retry-settings mono" role="group" aria-label="Настройки предыдущей попытки">
        <span>{savedModel?.displayName ?? settings.model}</span>
        <span>Веб {settings.web ? "вкл." : "выкл."}</span>
        <span>Скиллы {settings.skills?.join(", ") || "—"}</span>
        {savedCanvas && !changedCanvas && <span>Холст «{savedCanvas.title}» · чтение и обновление</span>}
      </div>}
      {useSavedAttempt ? (
        <>
          {!hasPlan && <p className="message-retry-hint">Подключите план ChatGPT, чтобы повторить запрос.</p>}
          <button type="button" className="button" disabled={busy || canvasPending || !hasPlan || !savedModel || !state.bridge} onClick={state.retry}>
            <span className="literal mono" aria-hidden="true">[r]</span> Повторить запрос
          </button>
        </>
      ) : prompt !== undefined && (
        <>
          <p className="message-retry-hint">{changedCanvas ? "Формат данных холста изменился. Назовите холст в новом сообщении." :
            missingCanvas ? "Выбранный ранее холст недоступен." :
            settings ? "Сохранённая модель недоступна." : "Для этой попытки доступен исходный текст."}</p>
          <button type="button" className="button" disabled={busy || Boolean(state.draft)} onClick={() => {
            if (!state.draft) { state.setDraft(prompt); focusPrompt(); }
          }}><span className="literal mono" aria-hidden="true">[&gt;]</span> В поле ввода</button>
        </>
      )}
    </div>
  );
}

function useDocumentDrop(enabled: boolean, attach: (files: File[]) => void) {
  const [active, setActive] = useState(false);
  const depth = useRef(0);
  const reset = useCallback(() => {
    depth.current = 0;
    setActive(false);
  }, []);

  useEffect(() => {
    const preventNavigation = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      if (!transfer || !(transfer.types.includes("Files") || transfer.types.includes("text/uri-list"))) return;
      event.preventDefault();
      if (event.type === "dragover") transfer.dropEffect = "none";
      else reset();
    };
    const cancelWithKeyboard = (event: KeyboardEvent) => { if (event.key === "Escape") reset(); };
    window.addEventListener("dragover", preventNavigation, true);
    window.addEventListener("drop", preventNavigation, true);
    window.addEventListener("dragend", reset);
    window.addEventListener("blur", reset);
    window.addEventListener("keydown", cancelWithKeyboard, true);
    return () => {
      window.removeEventListener("dragover", preventNavigation, true);
      window.removeEventListener("drop", preventNavigation, true);
      window.removeEventListener("dragend", reset);
      window.removeEventListener("blur", reset);
      window.removeEventListener("keydown", cancelWithKeyboard, true);
    };
  }, [reset]);

  useEffect(() => { if (!enabled) reset(); }, [enabled, reset]);

  return {
    active: active && enabled,
    events: {
      onDragEnter(event: ReactDragEvent<HTMLElement>) {
        if (!enabled || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        if (++depth.current === 1) setActive(true);
      },
      onDragOver(event: ReactDragEvent<HTMLElement>) {
        if (!enabled || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      },
      onDragLeave(event: ReactDragEvent<HTMLElement>) {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) reset();
        else if (depth.current > 1) depth.current--;
        else if (depth.current === 1) reset();
      },
      onDrop(event: ReactDragEvent<HTMLElement>) {
        if (!event.dataTransfer.types.includes("Files")) return;
        reset();
        if (enabled) attach(Array.from(event.dataTransfer.files));
      },
    },
  };
}

function App() {
  const state = useConsole();
  const [screen, setScreen] = useState<Screen>("chat");
  const [historyOpen, setHistoryOpen] = useState(true);
  const [canvasTab, setCanvasTab] = useState<string>();
  const [previewTab, setPreviewTab] = useState<string>();
  const [pausedBackground, setPausedBackground] = useState(false);
  const [checked, setChecked] = useState<{ draftId: string; tabs: string[] }>();
  const [showLatest, setShowLatest] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("account");
  const [panel, setPanel] = useState<ControlPanel>();
  const drop = useDocumentDrop(state.canDropDocuments && !panel && screen === "chat", state.attachDropped);
  const dropReport = state.dropReport;
  const [layoutSeed, setLayoutSeed] = useState<{ command: string; description: string }>();
  const [dockTabs, setDockTabs] = useState<Partial<Record<DockPosition, LayoutPanel>>>({});
  const [navigationActive, setNavigationActive] = useState<LayoutPanel>("sessions");
  const [navigationDialog, setNavigationDialog] = useState<{ target: LayoutPanel; title: string }>();
  const [inspection, setInspection] = useState<Inspection>();
  const [model, setModel] = useState("");
  const [web, setWeb] = useState(false);
  const [skills, setSkills] = useState<string[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  const modelSelect = useRef<HTMLSelectElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const followTranscript = useRef(true);
  const historyToggle = useRef<HTMLButtonElement>(null);
  const sourceDetail = useRef<HTMLDivElement>(null);
  const traceHeading = useRef<HTMLHeadingElement>(null);
  const previewHeading = useRef<HTMLSpanElement>(null);
  const canvasPreviewHeading = useRef<HTMLHeadingElement>(null);
  const canvasScreenRegion = useRef<HTMLElement>(null);
  const layoutLauncher = useRef<HTMLButtonElement>(null);
  const componentLibrary = useRef<HTMLDivElement>(null);
  const nativeCanvas = Boolean(state.bridge?.canvasRead);
  const design = state.canvas?.design;
  const tabs = design?.tabs ?? [];
  const pendingCanvas = state.canvasPreview;
  const previewDesign = pendingCanvas?.design;
  const changedTabs = previewDesign?.tabs.filter((tab, index) => {
    const before = tabs[index];
    return !before || before.title !== tab.title || !sameCanvasContent(before, tab);
  }) ?? [];
  const requiredTabs = changedTabs.filter(tab => !tab.legacyPanel && !tab.nativeComponent &&
    !tabs.some(before => sameCanvasContent(before, tab)));
  const removedTabs = pendingCanvas ? tabs.filter(tab => !pendingCanvas.design.tabs.some(next => next.id === tab.id)) : [];
  const activePreviewTab = changedTabs.find(tab => tab.id === previewTab) ?? requiredTabs[0] ?? changedTabs[0];
  const previewAppearance = previewDesign && (JSON.stringify(previewDesign.theme) !== JSON.stringify(design?.theme) ||
    previewDesign.background?.color !== design?.background?.color || previewDesign.background?.assetId !== design?.background?.assetId ||
    previewDesign.background?.program !== design?.background?.program);
  const localCanvasPreview = pendingCanvas && !Object.values(state.chat?.canvasDrafts ?? {}).some(draft => draft.id === pendingCanvas.id);
  const previewId = pendingCanvas?.id;
  const checkGuest = useCallback((id: string | undefined, ready: boolean) => {
    if (!previewId || !id) return;
    setChecked(previous => {
      const current = previous?.draftId === previewId ? previous.tabs : [];
      return { draftId: previewId, tabs: ready ? [...new Set([...current, id])] : current.filter(tab => tab !== id) };
    });
  }, [previewId]);
  const canApplyCanvas = !requiredTabs.length ||
    (checked?.draftId === previewId && requiredTabs.every(tab => checked?.tabs.includes(tab.id)));
  const activeTab = tabs.find(tab => tab.id === canvasTab);
  const showHistory = screen === "chat" && historyOpen;
  const layout = nativeCanvas ? defaultLayout : state.preview?.layout ?? state.layout.active.layout;
  const navigation: LayoutNavigationItem[] = [...(layout.navigation ?? defaultNavigation),
    ...tabs.map((tab, index) => ({ target: canvasTarget(tab), title: tab.title, mark: String(index + 1) }))];
  const customPanels = nativeCanvas ? state.layout.active.layout.customPanels : layout.customPanels;
  const currentModel = state.models.some(item => item.slug === model) ? model : state.models[0]?.slug ?? "";
  const savedHistory = state.chat?.messages ?? [];
  const finalReply = state.run?.final;
  const history = finalReply && !savedHistory.some(message => message.id === finalReply.id)
    ? [...savedHistory, finalReply] : savedHistory;
  const activeRunId = state.chat?.activeRunId;
  const streamingReply: ChatMessage | undefined = state.running && activeRunId ? {
    id: activeRunId, role: "assistant", text: state.run?.text ?? "", sources: [], tools: state.run?.tools ?? [],
  } : undefined;
  const transcriptMessages = streamingReply ? [...history, streamingReply] : history;
  const lastMessage = history.at(-1);
  const lastAttempt = lastMessage?.role === "assistant" && (lastMessage.status === "failed" || lastMessage.status === "cancelled")
    ? lastMessage : undefined;
  const previousPrompt = lastAttempt ? history.at(-2) : undefined;
  const retry = state.chat?.retry?.runId === lastAttempt?.id ? state.chat?.retry : undefined;
  const notice = state.notice === retry?.error?.message ? undefined : state.notice;
  const replies = history.filter(message => message.role === "assistant");
  const replyNumbers = new Map(replies.map((reply, index) => [reply.id, String(index + 1).padStart(2, "0")]));
  const display = inspection?.chatId === state.chat?.id ? inspection : undefined;
  const selected = display?.source;
  const pinnedReply = replies.find(reply => reply.id === display?.replyId);
  const currentReply = state.running ? undefined : state.run?.final ?? replies.at(-1);
  const archivedReply = pinnedReply?.id !== currentReply?.id ? pinnedReply : undefined;
  const sources = archivedReply?.sources ?? [...new Map(history.flatMap(message => message.sources).map(source => [sourceKey(source), source])).values()];
  const selectedSourceKey = selected && sourceKey(selected);
  const citedReply = pinnedReply ?? replies.findLast(message => message.sources.length > 0);
  const citedSources = new Map((citedReply?.sources ?? []).map(source => [sourceKey(source), source]));
  const cited = [...citedSources.values()];
  const evidence = cited.slice(0, 3);
  if (evidence.length === 3 && evidence.every(source => source.type === evidence[0].type)) {
    const otherKind = cited.find(source => source.type !== evidence[0].type);
    if (otherKind) evidence[2] = otherKind;
  }
  const selectedEvidence = selectedSourceKey && citedSources.get(selectedSourceKey);
  if (selectedEvidence && !evidence.some(source => sourceKey(source) === selectedSourceKey)) {
    const sameKind = evidence.findLastIndex(source => source.type === selectedEvidence.type);
    evidence[sameKind < 0 ? evidence.length - 1 : sameKind] = selectedEvidence;
  }
  const liveTools = streamingReply?.tools ?? currentReply?.tools ?? [];
  const selectedSkills = skills.filter(name => state.extensions.skills.some(item => item.enabled && item.name === name));
  const sourceDock = dockPositions.find(position => layout[position]?.panels.includes("sources"));
  const traceDock = dockPositions.find(position => layout[position]?.panels.includes("trace"));
  const attachmentsDocked = dockPositions.some(position => layout[position]?.panels.includes("attachments"));
  const hasHistory = history.length > 0 || state.running;
  const needsConnection = !state.session?.planEnabled && !hasHistory;
  const workingTool = streamingReply?.tools.findLast(tool => tool.status === "running");
  const signalPhase: SignalPhase = !streamingReply ? "idle" : workingTool ? "tool" : streamingReply.text ? "writing" : "thinking";
  const signalProps = { kind: layout.ascii, phase: signalPhase, motion: layout.signalMotion, glyphStyle: layout.signalGlyphs, art: layout.signalArt };
  const signalStatus = { idle: currentModel ? "Готов к запросу" : "Подключите модель", thinking: "Готовлю ответ",
    tool: "Работает инструмент", writing: "Пишу ответ" }[signalPhase];
  const signalEvidence = <SignalEvidence sources={evidence} selectedKey={selectedSourceKey}
    origin={citedReply && citedReply.id !== currentReply?.id ? `Ответ ${replyNumbers.get(citedReply.id)}` : undefined}
    inspect={source => inspect(source, true, citedReply?.id)} />;

  const newChat = useCallback(() => {
    followTranscript.current = true;
    setShowLatest(false);
    state.beginBlank();
    state.setCanvasPreview(undefined);
    setInspection(undefined);
    setWeb(false);
    setPanel(undefined);
    setScreen("chat");
    setNavigationActive("sessions");
    requestAnimationFrame(() => input.current?.focus());
  }, [state.beginBlank, state.setCanvasPreview]);

  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === "k") { event.preventDefault(); setPanel("commands"); }
      if (event.key.toLowerCase() === "n") { event.preventDefault(); newChat(); }
      if (event.key === ",") { event.preventDefault(); setPanel(undefined); setScreen("settings"); }
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [newChat]);

  useEffect(() => state.bridge?.onSettingsRequest?.(() => {
    setPanel(undefined);
    setScreen("settings");
  }), [state.bridge]);

  useEffect(() => {
    if (!state.preview?.id) return;
    const launcher = layoutLauncher.current;
    const frame = requestAnimationFrame(() => previewHeading.current?.focus());
    return () => { cancelAnimationFrame(frame); launcher?.focus(); };
  }, [state.preview?.id]);
  useLayoutEffect(() => {
    if (!previewId || screen !== "chat") return;
    const heading = canvasPreviewHeading.current;
    heading?.closest(".canvas-draft-card")?.scrollIntoView({ block: "nearest" });
    heading?.focus({ preventScroll: true });
  }, [previewId, screen]);
  useEffect(() => {
    if (screen !== "canvas") return;
    if (!activeTab) setScreen("chat");
    else canvasScreenRegion.current?.focus({ preventScroll: true });
  }, [screen, activeTab?.id]);
  useLayoutEffect(() => {
    const container = transcript.current;
    if (screen === "chat" && hasHistory && container && followTranscript.current) container.scrollTop = container.scrollHeight;
  }, [screen, hasHistory, transcriptMessages.length, state.chat?.id, streamingReply?.text, finalReply?.text, liveTools.length]);
  useEffect(() => {
    const container = transcript.current;
    if (screen !== "chat" || !container) return;
    const resize = new ResizeObserver(() => {
      if (followTranscript.current) container.scrollTop = container.scrollHeight;
    });
    resize.observe(container);
    return () => resize.disconnect();
  }, [screen]);

  function followLatest() {
    followTranscript.current = true;
    setShowLatest(false);
    const container = transcript.current;
    if (container) container.scrollTop = container.scrollHeight;
  }

  function showScreen(value: Screen) {
    setPanel(undefined);
    setScreen(value);
  }
  function showSettings(section = settingsSection) {
    setSettingsSection(section);
    showScreen("settings");
  }
  function returnToChat() {
    showScreen("chat");
    requestAnimationFrame(() => input.current?.focus());
  }
  function showPanel(value: ControlPanel) {
    if (value === "layout") setLayoutSeed(undefined);
    if (screen === "settings" && isSettingsSection(value)) {
      showSettings(value);
      return;
    }
    setPanel(value);
  }
  function selectTab(position: DockPosition, active: LayoutPanel) {
    setDockTabs(previous => ({ ...previous, [position]: active }));
    setNavigationActive(navigation.some(item => item.target === active) ? active : "sessions");
  }
  function showNavigationPanel(target: LayoutPanel, title: string) {
    const position = dockPositions.find(position => layout[position]?.panels.includes(target));
    if (position) {
      showScreen("chat");
      selectTab(position, target);
      requestAnimationFrame(() => document.getElementById(`panel-${position}-${target}`)?.scrollIntoView({ block: "nearest" }));
      return;
    }
    setNavigationDialog({ target, title });
    showPanel("navigation");
  }
  function navigate(target: LayoutNavigationTarget | "sessions" | "settings") {
    if (target === "sessions") {
      setHistoryOpen(screen !== "chat" || !historyOpen);
      showScreen("chat");
    }
    else if (target === "settings") showSettings();
    else if (target === "trace") showTrace();
    else if (target === "workspace") { setScreen("chat"); showPanel("project"); }
    else if (target === "components") showSettings("components");
    else {
      const tab = tabs.find(tab => canvasTarget(tab) === target);
      if (tab) {
        setCanvasTab(tab.id);
        showScreen("canvas");
        return;
      }
      const item = navigation.find(item => item.target === target);
      if (item) showNavigationPanel(target, item.title);
    }
  }
  function previewComponent(kind: LayoutComponentKind) {
    if (nativeCanvas) {
      void state.previewCanvasComponent(kind);
      showScreen("chat");
      return;
    }
    const library = componentLibrary.current;
    void state.previewComponent(kind, ({ draft, panel }) => {
      if (!library || componentLibrary.current !== library) return;
      selectTab("right", panel);
      state.setPreview(draft);
      showScreen("chat");
    });
  }
  function inspect(source: Source, focusDetail = false, replyId?: string) {
    if (!state.chat) return;
    const key = sourceKey(source);
    const contains = (reply: typeof pinnedReply) => reply?.sources.some(candidate => sourceKey(candidate) === key);
    const owner = replyId ?? (contains(pinnedReply) ? pinnedReply?.id : replies.findLast(contains)?.id);
    setInspection({ chatId: state.chat.id, replyId: owner, source });
    if (sourceDock) selectTab(sourceDock, "sources");
    else showPanel("source");
    if (focusDetail) requestAnimationFrame(() => sourceDetail.current?.focus({ preventScroll: true }));
  }
  function showTrace(replyId?: string) {
    setScreen("chat");
    setInspection(replyId && state.chat ? { chatId: state.chat.id, replyId } : undefined);
    if (traceDock) selectTab(traceDock, "trace");
    else showPanel("trace");
    requestAnimationFrame(() => traceHeading.current?.focus({ preventScroll: true }));
  }
  function openChat(id: string) {
    showScreen("chat");
    setNavigationActive("sessions");
    if (id === state.chat?.id) return;
    state.setCanvasPreview(undefined);
    followTranscript.current = true;
    setShowLatest(false);
    setInspection(undefined);
    setWeb(false);
    void state.openChat(id);
  }
  function send() {
    const typed = state.draft.trim();
    const description = layoutRequest(typed);
    if (description !== undefined) {
      if (nativeCanvas && description) {
        if (!state.running && !state.activity && currentModel) {
          void state.send("Измени оформление Orbit. " + description, currentModel, false, []);
        }
        return;
      }
      setLayoutSeed({ command: state.draft, description });
      setPanel("layout");
      return;
    }
    if (!typed || typed === "/" || typed === "$" || state.running || state.activity || !currentModel) return;
    const shortcut = /^\$([a-z0-9-]+)(?:\s+|$)/u.exec(typed);
    const skill = shortcut && state.extensions.skills.find(({ name, enabled }) => enabled && name === shortcut[1]);
    const prompt = skill && shortcut ? typed.slice(shortcut[0].length).trimStart() : typed;
    const chosen = skill ? [...new Set([...selectedSkills, skill.name])] : selectedSkills;
    if (!prompt) {
      setSkills(chosen);
      state.setDraft("");
      return;
    }
    setInspection(undefined);
    void state.send(prompt, currentModel, web, chosen);
    setWeb(false);
  }

  const commands: Command[] = [
    { name: "/new", label: "Новый диалог", action: newChat },
    { name: "/model", label: "Выбрать модель", action: () => { showScreen("chat"); requestAnimationFrame(() => modelSelect.current?.focus()); } },
    { name: "/sessions", label: "Показать чаты", action: () => { setHistoryOpen(true); showScreen("chat"); } },
    { name: "/skills", label: "Скиллы", action: () => showPanel("skills") },
    { name: "/mcp", label: "MCP-серверы", action: () => showPanel("mcp") },
    { name: "/layout", label: "Изменить интерфейс", action: () => showPanel("layout") },
    { name: "/components", label: "Библиотека компонентов", action: () => showPanel("components") },
    { name: "/account", label: "Подключение", action: () => showPanel("account") },
  ];
  const traceProps = {
    tools: archivedReply?.tools ?? liveTools,
    label: archivedReply ? `Ответ ${replyNumbers.get(archivedReply.id)}` : "Текущий ответ",
    current: !archivedReply,
    onShowCurrent: () => showTrace(),
  };
  const traceKey = archivedReply?.id ?? state.chat?.activeRunId ?? currentReply?.id ?? state.chat?.id;
  const builtins: Record<LayoutBuiltinPanel, ReactNode> = {
    sessions: <Sessions state={state} newChat={newChat} openChat={openChat} showPanel={showPanel} />,
    settings: <nav className="dock-settings" aria-label="Настройки Orbit">
      {settingsActions.map(({ panel, mark, title }) => <button key={panel} className="dock-settings-action" type="button"
        onClick={() => showPanel(panel)}><span className="mono literal" aria-hidden="true">{mark}</span><span>{title}</span></button>)}
    </nav>,
    trace: <RunTrace key={traceKey} {...traceProps} headingRef={traceHeading} />,
    sources: <Sources sources={sources} selected={selected} inspect={inspect} open={state.openSource} detail={sourceDetail} />,
    extensions: <div className="extension-overview">
      <button type="button" onClick={() => showPanel("skills")}><span className="literal mono" aria-hidden="true">/</span><span>Скиллы</span><strong>{state.extensions.skills.filter(item => item.enabled).length}</strong></button>
      <button type="button" onClick={() => showPanel("mcp")}><span className="literal mono" aria-hidden="true">::</span><span>MCP</span><strong>{state.extensions.servers.filter(item => item.connected).length}</strong></button>
    </div>,
    attachments: state.chat?.documents.length ? <AttachmentList documents={state.chat.documents} />
      : <p className="empty-row">В диалоге пока нет файлов.</p>,
    signal: <div className="docked-signal">
      <div className="docked-signal-art"><Signal {...signalProps} /></div>
      {signalEvidence}
    </div>,
  };
  function renderWidget(widget: LayoutWidget) {
    switch (widget.kind) {
      case "sources": {
        const filtered = widget.sourceFilter === "all" ? sources
          : sources.filter(source => source.type === (widget.sourceFilter === "web" ? "web" : "document"));
        return <Sources sources={filtered} selected={selected} inspect={source => inspect(source, true)} open={state.openSource} />;
      }
      case "status": return <div className="widget-status">
        <span><span className="mono literal" aria-hidden="true">{state.running ? "[~]" : "[+]"}</span> {signalStatus}</span>
        <span className="mono muted">{currentModel || "Нет модели"}</span>
      </div>;
      case "workspace": return <div className="widget-workspace">
        <p className="mono">{state.chat?.projectFolder?.name ?? "Папка не подключена"}</p>
        <div className="widget-actions">
          <button type="button" className="text-button" onClick={() => showPanel("project")}>Настроить папку</button>
          {!!state.chat?.projectEdits?.length && <button type="button" className="text-button" onClick={() => showPanel("project-edits")}>
            Правки проекта ({state.chat.projectEdits.length})</button>}
        </div>
      </div>;
      case "attachments": return <>
        {builtins.attachments}
        <button type="button" className="text-button" onClick={state.attach} disabled={!state.session?.planEnabled || Boolean(state.activity)}>Добавить файл</button>
      </>;
      case "trace": return <RunTrace key={traceKey} {...traceProps} />;
      case "signal": case "extensions": case "sessions": case "settings": return builtins[widget.kind];
      default: return null;
    }
  }
  const dockContents: Partial<Record<LayoutPanel, ReactNode>> = { ...builtins };
  for (const panel of customPanels) dockContents[`custom:${panel.id}`] = <CustomPanel panel={panel} renderLeaf={renderWidget} />;
  function canvasBody(tab: CanvasTab) {
    if (tab.legacyPanel) return dockContents[tab.legacyPanel];
    if (tab.nativeComponent) return renderWidget({ id: tab.id, kind: tab.nativeComponent, children: [], sourceFilter: "all" });
    return undefined;
  }
  function canvasDraftCard(reference: CanvasDraftRef) {
    const expanded = previewId === reference.id && previewDesign && state.bridge;
    if (!expanded) {
      return <div className="canvas-draft-card">
        <span>{reference.summary}</span>
        <button className="button" type="button" disabled={Boolean(state.activity)} onClick={() => {
          setPreviewTab(undefined);
          void state.openCanvasPreview(reference.id);
        }}>Посмотреть изменения</button>
      </div>;
    }
    const refreshRules = pendingCanvas?.portfolioRefresh ?? [];
    return <section className="canvas-draft-card" data-expanded={true} aria-labelledby="canvas-preview-heading">
      <h2 id="canvas-preview-heading" ref={canvasPreviewHeading} tabIndex={-1}>Предпросмотр оформления</h2>
      <p>{reference.summary}</p>
      {refreshRules.length > 0 && <div className="canvas-draft-refresh">
        <strong>Автообновление после применения</strong>
        <ul>
          {refreshRules.map(rule => <li key={rule.tabId}>
            {refreshRules.length > 1 && <span>{previewDesign.tabs.find(tab => tab.id === rule.tabId)?.title}</span>}
            <span>{rule.serverName} · <code>{rule.toolName}</code></span>
            <span className="muted">Интервал {rule.intervalSeconds} с · уведомление при пересечении лимита {rule.limitPct.toLocaleString("ru-RU")}%</span>
          </li>)}
        </ul>
      </div>}
      {previewAppearance && <div className="canvas-appearance-sample" data-theme={previewDesign.theme.preset} style={canvasAppearanceStyle(previewDesign.theme)}>
        {previewDesign.background && <AnimatedBackground bridge={state.bridge!} background={previewDesign.background}
          draftId={reference.id} active={screen === "chat" && !panel} paused={pausedBackground} onError={state.report} />}
        <div className="canvas-appearance-caption"><strong>Тема и фон</strong><span>Текст · акцент</span></div>
      </div>}
      {removedTabs.length > 0 && <p className="muted">Убираются из меню {removedTabs.map(tab => `«${tab.title}»`).join(", ")}</p>}
      {changedTabs.length > 1 && <div className="canvas-draft-tabs" role="group" aria-label="Изменённые холсты">
        {changedTabs.map(tab => <button key={tab.id} className="button" type="button" aria-pressed={tab.id === activePreviewTab?.id}
          onClick={() => setPreviewTab(tab.id)}>{tab.title}</button>)}
      </div>}
      {activePreviewTab && <CanvasSurface bridge={state.bridge!} tab={activePreviewTab} draftId={reference.id} rev={pendingCanvas!.baseRev}
        visible={screen === "chat" && !panel && !drop.active} nativeBody={canvasBody(activePreviewTab)} onReady={checkGuest} variant="inline" />}
      <div className="canvas-draft-actions">
        {!canApplyCanvas && <span className="muted" role="status">Дождитесь загрузки изменённых холстов</span>}
        <button className="button" type="button" onClick={() => {
          state.setCanvasPreview(undefined);
          requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
        }}>Вернуться</button>
        <button className="button primary" type="button" disabled={!canApplyCanvas || Boolean(state.activity)} onClick={() => {
          void state.applyCanvas(() => {
            if (refreshRules[0]) {
              setCanvasTab(refreshRules[0].tabId);
              showScreen("canvas");
            } else {
              requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
            }
          });
        }}>Применить</button>
      </div>
    </section>;
  }
  function dock(position: DockPosition) {
    return <Dock position={position} dock={layout[position]} preferred={dockTabs[position]} contents={dockContents}
      customPanels={customPanels} select={active => selectTab(position, active)} />;
  }
  function settingsContent(section: SettingsSection, embedded = false) {
    switch (section) {
      case "components": return <div ref={componentLibrary}>
        <ComponentLibrary busy={!state.bridge || Boolean(state.activity)} onPreview={previewComponent} leftNavigation={nativeCanvas} />
      </div>;
      case "account": return <Account state={state} />;
      case "skills": return <Skills state={state} />;
      case "mcp": return <Mcp state={state} />;
      case "portfolio": return <PortfolioRefresh state={state} />;
      case "layout": return nativeCanvas
        ? <AppearanceEditor state={state} model={currentModel} initialPrompt={embedded ? undefined : layoutSeed?.description}
          close={() => showScreen("chat")} send={prompt => {
            showScreen("chat");
            void state.send("Измени оформление Orbit. " + prompt, currentModel, false, [], { clearDraft: false });
          }} />
        : <LayoutEditor state={state} model={currentModel} initialPrompt={embedded ? undefined : layoutSeed?.description} close={() => {
        if (!embedded && layoutSeed?.command === state.draft) state.setDraft("");
        showScreen("chat");
      }} />;
    }
  }
  const stopFromScreen = state.running && <button className="button stop" type="button" onClick={state.cancel}>
    <span aria-hidden="true">[#]</span> Остановить
  </button>;
  const modelControl = <select className="composer-model" ref={modelSelect} value={currentModel} disabled={!state.models.length}
    onChange={event => setModel(event.target.value)} aria-label="Модель">
    {!state.models.length && <option value="">Нет модели</option>}
    {state.models.map(item => <option value={item.slug} key={item.slug}>{item.displayName}</option>)}
  </select>;
  function connectionButton(primary = false) {
    return <button className={primary ? "button primary" : "button account-trigger"} onClick={() => showPanel("account")} data-testid="desktop-connection">
      {primary ? (state.session?.authenticated ? "Включить доступ к модели" : "Подключить ChatGPT") : state.session?.planEnabled ? "ChatGPT" : "Подключение"}
    </button>;
  }

  return (
    <div className="console" data-testid="harness-shell" data-theme={design?.theme.preset ?? layout.theme} data-density={layout.density}
      data-text-size={layout.textSize} data-inline-signal={layout.inlineSignal}
      style={canvasAppearanceStyle(design?.theme ?? { preset: layout.theme })}>
      <header className="topline">
        <div className="brand"><span className="brand-glyph mono" aria-hidden="true">[&gt;]</span><strong>ORBIT</strong></div>
        <div className="topline-actions">
          {screen === "canvas" && <>
            <button className="text-button" type="button" onClick={returnToChat}>К диалогу</button>
            {activeTab && !activeTab.legacyPanel && !activeTab.nativeComponent && <button className="text-button mono" type="button"
              aria-label="Перейти в холст" title="Перейти в холст · обратно ⌘ Esc" disabled={Boolean(panel)}
              onClick={() => void state.bridge?.canvasFocus?.().catch(state.report)}>[↳]</button>}
            {stopFromScreen}
          </>}
          <button className="text-button" ref={layoutLauncher} onClick={() => showPanel("layout")}><code>/layout</code> <span>Изменить интерфейс</span></button>
          {design?.background?.program && screen === "chat" && <button className="text-button" type="button" aria-pressed={pausedBackground}
            onClick={() => setPausedBackground(value => !value)}>{pausedBackground ? "Оживить фон" : "Пауза фона"}</button>}
          <button className="text-button" onClick={() => showPanel("commands")} aria-label="Команды"><kbd>⌘ K</kbd></button>
          {(!needsConnection || screen === "settings") && connectionButton()}
        </div>
      </header>
      {state.preview && (
        <div className="preview-banner">
          <span className="preview-description" role="status" tabIndex={-1} ref={previewHeading}>
            <strong className="mono literal">[ПРОСМОТР]</strong><span>{state.preview.label}</span>
          </span>
          <button className="button" onClick={() => state.setPreview(undefined)}>Вернуться</button>
          <button className="button primary" disabled={Boolean(state.activity)} onClick={state.apply}>Применить</button>
        </div>
      )}
      <main className="workspace" data-view={screen}>
        <NavigationRail items={navigation} active={screen === "settings" ? "settings" : screen === "canvas" && activeTab ?
          canvasTarget(activeTab) : navigationActive} onNewChat={newChat}
          historyOpen={showHistory} historyToggle={historyToggle}
          onChats={() => navigate("sessions")} onSettings={() => navigate("settings")} onNavigate={navigate} />
        <ChatHistory chats={state.chats} activeId={state.chat?.id} busy={Boolean(state.activity)} onOpenChat={openChat}
          onPin={state.setChatPinned} hidden={!showHistory} onClose={() => {
            setHistoryOpen(false);
            historyToggle.current?.focus();
          }} />
        {screen === "settings" && <SettingsScreen section={settingsSection} onSection={setSettingsSection} onBack={returnToChat} actions={stopFromScreen}>
          {state.notice && <p className="notice" role="alert">{state.notice}</p>}
          {settingsContent(settingsSection, true)}
        </SettingsScreen>}
        {screen === "canvas" && activeTab && state.bridge && <section className="canvas-screen"
          aria-label={activeTab.title} tabIndex={-1} ref={canvasScreenRegion}>
          {state.notice && <p className="notice" role="alert">{state.notice}</p>}
          <CanvasSurface bridge={state.bridge} tab={activeTab} rev={state.canvas?.rev ?? 0}
            visible={!panel} nativeBody={canvasBody(activeTab)} variant="screen" />
        </section>}
        {screen === "chat" && dock("top")}
        {screen === "chat" && dock("left")}
        <section className="conversation" aria-label="Диалог" hidden={screen !== "chat"} data-testid="document-drop-zone"
          data-empty={!hasHistory} data-connected={Boolean(state.session?.planEnabled)} {...drop.events}>
          {state.bridge && design?.background && <AnimatedBackground key={state.canvas?.rev} bridge={state.bridge} background={design.background}
            active={screen === "chat" && !previewAppearance} paused={pausedBackground} onError={state.report} />}
          <div className="dialog-heading">
            <div className="dialog-title"><h1>{state.chat?.title || "Новый диалог"}</h1></div>
          </div>
          {layout.inlineSignal && hasHistory && <section className="inline-signal" aria-label="ASCII-карта">
            <Signal {...signalProps} compact />
            <div className="inline-signal-readout">
              <div className="inline-signal-caption mono">
                <span role="status" aria-live={streamingReply ? "off" : "polite"} aria-atomic="true">{signalStatus}</span>
                {layout.signalArt && <span className="inline-signal-name">{layout.signalArt.title}</span>}
              </div>
              {signalEvidence}
            </div>
          </section>}
          <div className="transcript" ref={transcript} data-canvas-viewport aria-live={state.running ? "off" : "polite"}
            onScroll={event => {
              if (!hasHistory || screen !== "chat") return;
              const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
              followTranscript.current = scrollHeight - scrollTop - clientHeight <= 48;
              setShowLatest(!followTranscript.current);
            }}>
            {!hasHistory && !localCanvasPreview ? (
              <div className="empty-workspace">
                {layout.inlineSignal && <Signal {...signalProps} />}
                <div className="empty-call">
                  <h2>{needsConnection ? "Начните работу в Orbit" : "Чем займёмся?"}</h2>
                  {needsConnection && <>
                    <p>{state.session?.authenticated ? "Разрешите Orbit использовать модель из вашего плана ChatGPT." : "Подключите ChatGPT, чтобы задавать вопросы и работать с файлами."}</p>
                    {connectionButton(true)}
                  </>}
                </div>
              </div>
            ) : (
              <div className="messages">
                {transcriptMessages.map(message => {
                  const streaming = message === streamingReply;
                  const summary = message.tools.length === 1 ? message.tools[0].summary : `Инструменты · ${message.tools.length}`;
                  return <article className={`message message-${message.role}`} key={message.id}
                    data-testid={streaming ? "harness-run" : undefined}>
                    <header className="message-label">
                      {message.role === "user" ? "Вы" : "Orbit"}
                      {streaming && signalPhase !== "idle" && <ReplyActivity phase={signalPhase} motion={layout.signalMotion}
                        label={workingTool?.summary || signalStatus} />}
                      {message.status === "failed" && <span className="message-status">
                        {message.id === retry?.runId && retry.error?.code === "interrupted" ? "Прервано перезапуском" : "Прервано"}
                      </span>}
                      {message.status === "cancelled" && <span className="message-status">Остановлено</span>}
                    </header>
                    {message.text && <Transcript message={message} inspect={source => inspect(source, true, message.id)} />}
                    {message.role === "assistant" && message.tools.length > 0 && <div className="message-activity">
                      <button className="message-trace text-button" type="button"
                        aria-label={streaming ? "Ход работы" : `Трасса ответа ${replyNumbers.get(message.id)}`}
                        aria-pressed={streaming ? undefined : pinnedReply?.id === message.id}
                        onClick={() => showTrace(streaming ? undefined : message.id)}>
                        <span aria-hidden="true">[~]</span>{streaming ? "Ход работы" : summary}
                      </button>
                    </div>}
                    {state.chat?.canvasDrafts?.[message.id] && canvasDraftCard(state.chat.canvasDrafts[message.id])}
                    {message.id === lastAttempt?.id && <RetryAttempt context={retry} state={state}
                      prompt={previousPrompt?.role === "user" ? previousPrompt.text : undefined} focusPrompt={() => input.current?.focus()} />}
                  </article>;
                })}
                {localCanvasPreview && pendingCanvas && canvasDraftCard(pendingCanvas)}
              </div>
            )}
          </div>
          {(notice || dropReport) && <div className="workspace-notices">
            {notice && <div className="workspace-notice" role="alert"><span className="mono" aria-hidden="true">[!]</span><span>{notice}</span>
              <button className="text-button mono" aria-label="Закрыть сообщение" onClick={() => state.setNotice(undefined)}>[x]</button></div>}
            {dropReport && <div className="workspace-notice document-drop-report" role={dropReport.rejected.length ? "alert" : "status"}>
              <span className="mono" aria-hidden="true">{dropReport.rejected.length ? "[!]" : "[+]"}</span>
              <div className="document-drop-results">
                <strong>Добавлено {dropReport.added.length} из {dropReport.total}</strong>
                {dropReport.rejected.length > 0 && <ul aria-label="Отклонённые файлы">
                  {dropReport.rejected.map(({ name, message }, index) => <li key={index}><b>{name}</b> {message}</li>)}
                </ul>}
              </div>
              <button type="button" className="text-button mono" aria-label="Закрыть результат добавления" onClick={state.dismissDropReport}>[x]</button>
            </div>}
          </div>}
          {hasHistory && showLatest && <button className="button transcript-jump" type="button" onClick={followLatest}>
            К последнему ответу <span aria-hidden="true">↓</span>
          </button>}
          {(state.session?.authenticated || hasHistory) && <Composer state={state} model={currentModel} modelControl={modelControl} input={input} web={web} setWeb={setWeb}
            chosen={selectedSkills} setChosen={setSkills} commands={commands} onSend={send} showPanel={showPanel}
            showAttachments={!attachmentsDocked} />}
          {drop.active && <div className="document-drop-overlay" data-testid="document-drop-overlay" role="status">
            <div className="document-drop-label">
              <strong><span className="literal mono" aria-hidden="true">[+]</span> Отпустите файлы</strong>
              <p className="mono">PDF, MD, TXT, CSV · до 10 МБ на файл</p>
              <p>Найденные фрагменты могут передаваться модели для ответа.</p>
            </div>
          </div>}
        </section>
        {screen === "chat" && !nativeCanvas && dock("right")}
        {screen === "chat" && dock("bottom")}
      </main>
      <footer className="statusline mono">
        <div><span className="literal" aria-hidden="true">{state.running ? "[~]" : "[+]"}</span> {state.running ? "Агент работает" : "Локальное окно"}</div>
        <div className="status-right"><span>REV {state.canvas?.rev ?? state.layout.active.rev}</span></div>
      </footer>
      {panel && <Panel key={panel} kind={panel} title={panel === "navigation" ? navigationDialog?.title : undefined} close={() => setPanel(undefined)}>
        {state.notice && <p className="notice" role="alert">{state.notice}</p>}
        {isSettingsSection(panel) && settingsContent(panel)}
        {panel === "project" && <ProjectFolder state={state} close={() => setPanel(current => current === "project" ? undefined : current)} />}
        {panel === "project-edits" && <ProjectEditReview state={state} />}
        {panel === "navigation" && navigationDialog && <div className="settings-section">{dockContents[navigationDialog.target]}</div>}
        {panel === "source" && selected && <div className="settings-section"><SourceBody source={selected} open={state.openSource} focusRef={sourceDetail} /></div>}
        {panel === "trace" && <div className="settings-section"><RunTrace key={traceKey} {...traceProps} headingRef={traceHeading} /></div>}
        {panel === "commands" && <nav aria-label="Команды Orbit">
          {commands.map(command => <button key={command.name} className="command-row" type="button" onClick={command.action}><code>{command.name}</code><span>{command.label}</span></button>)}
        </nav>}
      </Panel>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
