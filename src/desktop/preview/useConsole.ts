import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, ModelInfo, SessionInfo, ToolStep } from "../../shared/contracts.js";
import type { CanvasDraft, CanvasState } from "../../shared/canvas.js";
import { defaultLayout } from "../../shared/desktop.js";
import type { DesktopBridge, DesktopChatDetail, DesktopChatSummary, DroppedDocumentsResult, ExtensionState, LayoutComponentDraft, LayoutComponentKind, LayoutDraft, LayoutState, RunRecord } from "../../shared/desktop.js";

declare global {
  interface Window { orbitDesktop?: DesktopBridge }
}

const emptyChat = "@new";
const mcpCheckActivity = "Проверяю подключения…";
const initialLayout: LayoutState = {
  active: { rev: 0, label: "Стандартный вид", layout: defaultLayout },
  canUndo: false, canRedo: false,
};

function detailsOf(reason: unknown) {
  return reason instanceof Error
    ? reason.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
    : "Не удалось выполнить операцию.";
}

export function projectRun(records: Map<number, RunRecord> | undefined) {
  let text = "";
  let final: ChatMessage | undefined;
  let status: "running" | "completed" | "failed" | "cancelled" = "running";
  let error: string | undefined;
  const tools = new Map<string, ToolStep>();
  for (const { event } of [...(records?.values() ?? [])].sort((a, b) => a.seq - b.seq)) {
    if (event.type === "text.delta") text += event.delta;
    if (event.type === "tool.started" || event.type === "tool.finished") tools.set(event.step.id, event.step);
    if (event.type === "run.finished") {
      final = event.message;
      error = event.error?.message;
      status = event.status;
    }
  }
  return { text, final, tools: [...tools.values()], status, error };
}

export function useConsole() {
  const bridge = window.orbitDesktop;
  const [session, setSession] = useState<SessionInfo>();
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [chats, setChats] = useState<DesktopChatSummary[]>([]);
  const [chat, setChat] = useState<DesktopChatDetail>();
  const [extensions, setExtensions] = useState<ExtensionState>({ skills: [], servers: [] });
  const [layout, setLayout] = useState(initialLayout);
  const [preview, setPreview] = useState<LayoutDraft>();
  const [canvas, setCanvas] = useState<CanvasState>();
  const [canvasPreview, setCanvasPreview] = useState<CanvasDraft>();
  const [records, setRecords] = useState<Record<string, Map<number, RunRecord>>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [activity, setActivity] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [dropReport, setDropReport] = useState<DroppedDocumentsResult & { chatId: string; total: number }>();
  const sequence = useRef(0);
  const pendingWrite = useRef(false);

  const mergeEvents = useCallback((incoming: RunRecord[]) => {
    if (!incoming.length) return;
    setRecords(previous => {
      const result = { ...previous };
      const changed = new Set<string>();
      for (const item of incoming) {
        if (!changed.has(item.runId)) {
          result[item.runId] = new Map(previous[item.runId]);
          changed.add(item.runId);
        }
        result[item.runId].set(item.seq, item);
      }
      return result;
    });
  }, []);

  const report = useCallback((reason: unknown) => setNotice(detailsOf(reason)), []);

  const refreshChats = useCallback(async () => {
    if (!bridge) return [];
    const result = await bridge.listChats();
    setChats(result);
    return result;
  }, [bridge]);

  const openChat = useCallback(async (id: string) => {
    if (!bridge) return;
    const generation = ++sequence.current;
    const result = await bridge.getChat(id);
    if (generation !== sequence.current) return;
    setChat(result);
    if (result.activeRunId) mergeEvents(await bridge.runEvents(result.activeRunId));
  }, [bridge, mergeEvents]);

  const initialize = useCallback(async (current: SessionInfo, selection?: { chatId: string | undefined; generation: number }) => {
    if (!bridge) return;
    setSession(current);
    if (!current.planEnabled) setModels([]);
    if (!current.authenticated) return;
    const generation = selection?.generation ?? sequence.current;
    const [available, history] = await Promise.allSettled([
      current.planEnabled ? bridge.models() : Promise.resolve<ModelInfo[]>([]),
      refreshChats(),
    ]);
    if (available.status === "fulfilled") setModels(available.value);
    else report(available.reason);
    if (history.status === "rejected") { report(history.reason); return; }
    if (generation !== sequence.current || (selection && !selection.chatId)) return;
    const next = history.value.find(item => item.id === selection?.chatId) ?? history.value[0];
    if (next) await openChat(next.id);
    else if (selection?.chatId) setChat(undefined);
  }, [bridge, openChat, refreshChats, report]);

  useEffect(() => {
    if (!bridge) return;
    const offRun = bridge.onRunEvent(record => mergeEvents([record]));
    const offLayout = bridge.onLayoutChange(value => { setLayout(value); setPreview(undefined); });
    const offCanvas = bridge.onCanvasChanged?.(value => {
      setCanvas(value); setCanvasPreview(undefined);
      setChat(chat => chat ? { ...chat, canvasDrafts: undefined } : chat);
    });
    void bridge.session().then((current) => {
      void bridge.layout().then(setLayout).catch(() => undefined);
      if (current.authenticated) void bridge.extensions().then(setExtensions).catch(() => undefined);
      void bridge.canvasRead?.().then(setCanvas).catch(report);
      return initialize(current);
    }).catch(report);
    return () => { offRun(); offLayout(); offCanvas?.(); };
  }, [bridge, initialize, mergeEvents, report]);

  const runId = chat?.activeRunId;
  const runRecords = runId ? records[runId] : undefined;
  const run = useMemo(() => runId ? projectRun(runRecords) : undefined, [runId, runRecords]);
  const finished = run?.status !== undefined && run.status !== "running";
  const running = Boolean(runId && !finished);
  const canDropDocuments = Boolean(bridge?.attachDroppedDocuments && session?.planEnabled && !activity);

  useEffect(() => {
    if (!runId || !finished || !chat?.id) return;
    if (run?.error) setNotice(run.error);
    void openChat(chat.id).catch(report);
    void refreshChats().catch(report);
  }, [chat?.id, runId, finished, run?.error, openChat, refreshChats, report]);

  const write = async (label: string, operation: () => Promise<void>) => {
    if (pendingWrite.current) return;
    pendingWrite.current = true;
    setNotice(undefined);
    setActivity(label);
    try { await operation(); } catch (reason) { report(reason); }
    finally { pendingWrite.current = false; setActivity(undefined); }
  };

  const setDraft = (value: string) => setDrafts(previous => ({ ...previous, [chat?.id ?? emptyChat]: value }));
  const draft = drafts[chat?.id ?? emptyChat] ?? "";

  const beginBlank = useCallback(() => {
    sequence.current++;
    setChat(undefined);
  }, []);

  async function ensureChat() {
    if (!bridge) throw new Error("Запустите Orbit Desktop.");
    if (chat) return chat;
    const generation = sequence.current;
    const created = await bridge.createChat();
    if (draft) setDrafts(previous => ({ ...previous, [created.id]: previous[emptyChat] ?? draft }));
    if (generation === sequence.current) setChat(created);
    setChats(previous => [created, ...previous.filter(item => item.id !== created.id)]);
    return created;
  }

  function attachDropped(files: File[]) {
    if (!bridge || !canDropDocuments || pendingWrite.current || !files.length) return;
    if (files.length > 5) { setNotice("Перетащите до пяти файлов за раз."); return; }
    return write("Добавление файлов…", async () => {
      const generation = sequence.current;
      setDropReport(undefined);
      const target = await ensureChat();
      const result = await bridge.attachDroppedDocuments(target.id, files);
      setDropReport({ ...result, chatId: target.id, total: files.length });
      if (result.added.length && generation === sequence.current) {
        const detail = await bridge.getChat(target.id);
        if (generation === sequence.current) setChat(current => current?.id === target.id ? detail : current);
      }
    });
  }

  async function followStartedRun(chatId: string, nextRun: string, generation: number) {
    if (!bridge) return;
    const updated = await bridge.getChat(chatId);
    if (generation === sequence.current) setChat({ ...updated, activeRunId: updated.activeRunId ?? nextRun });
    mergeEvents(await bridge.runEvents(nextRun));
    void refreshChats().catch(report);
  }

  function resolveProjectEdit(draftId: string, action: "apply" | "discard") {
    if (!bridge || !chat || running) return;
    const chatId = chat.id;
    return write(action === "apply" ? "Применяю правку…" : "Отклоняю правку…", async () => {
      const generation = sequence.current;
      try {
        if (action === "apply") await bridge.applyProjectEdit(chatId, draftId);
        else await bridge.discardProjectEdit(chatId, draftId);
      } catch (reason) {
        const detail = await bridge.getChat(chatId).catch(() => undefined);
        if (detail && generation === sequence.current) setChat(detail);
        throw reason;
      }
      const detail = await bridge.getChat(chatId);
      if (generation === sequence.current) setChat(detail);
    });
  }

  return {
    bridge, session, models, chats, chat, extensions, layout, preview, canvas, canvasPreview, running, run, draft, activity, notice,
    report, setNotice, setDraft, setPreview, setCanvasPreview, beginBlank,
    openCanvasPreview: (id: string) => bridge?.canvasPreview && write("Открываю предпросмотр…", async () => {
      const generation = sequence.current;
      const draft = await bridge.canvasPreview!(id);
      if (generation === sequence.current) setCanvasPreview(draft);
    }),
    previewCanvasComponent: (kind: LayoutComponentKind) => bridge?.canvasComponent && write("Готовлю предпросмотр…", async () => {
      const generation = sequence.current;
      const draft = await bridge.canvasComponent!(kind);
      if (generation === sequence.current) setCanvasPreview(draft);
    }),
    importCanvasBackground: (ready: () => void) => bridge?.canvasImportBackground && write("Подготавливаю изображение…", async () => {
      const generation = sequence.current;
      const draft = await bridge.canvasImportBackground!();
      if (draft && generation === sequence.current) { setCanvasPreview(draft); ready(); }
    }),
    applyCanvas: (ready: () => void) => bridge?.canvasApply && canvasPreview && write("Сохраняю оформление…", async () => {
      setCanvas(await bridge.canvasApply!(canvasPreview.id));
      setCanvasPreview(undefined);
      setChat(chat => chat ? { ...chat, canvasDrafts: undefined } : chat);
      ready();
    }),
    changeCanvas: (action: "undo" | "redo" | "reset") => bridge?.canvasChange && write("Переключаю версию…", async () => {
      const changed = await bridge.canvasChange!(action);
      setCanvas(changed);
      setCanvasPreview(undefined);
      if (changed.rev !== canvas?.rev) setChat(chat => chat ? { ...chat, canvasDrafts: undefined } : chat);
    }),
    canDropDocuments, attachDropped, dropReport: dropReport?.chatId === chat?.id ? dropReport : undefined,
    dismissDropReport: () => setDropReport(undefined),
    openChat: (id: string) => void openChat(id).catch(report),
    setChatPinned: (id: string, pinned: boolean) => bridge && write(pinned ? "Закрепляю чат…" : "Открепляю чат…", async () => {
      await bridge.setChatPinned(id, pinned);
      await refreshChats();
    }),
    signIn: () => bridge && write("Вход в ChatGPT…", async () => {
      const selection = session?.authenticated ? { chatId: chat?.id, generation: sequence.current } : undefined;
      await initialize(await bridge.signIn({ enablePlan: Boolean(session?.authenticated && !session.planEnabled) }), selection);
      setLayout(await bridge.layout());
      setCanvasPreview(undefined);
      setCanvas(await bridge.canvasRead?.());
      setExtensions(await bridge.extensions());
    }),
    refreshModels: () => bridge && session?.planEnabled && write("Обновляю список…", async () => setModels(await bridge.models())),
    signOut: () => bridge && write("Выход…", async () => {
      const { revoked } = await bridge.signOut();
      setSession(await bridge.session());
      setModels([]); setChats([]); setRecords({}); setDrafts({}); setPreview(undefined); beginBlank();
      setDropReport(undefined);
      setCanvas(await bridge.canvasRead?.()); setCanvasPreview(undefined);
      setLayout(initialLayout); setExtensions({ skills: [], servers: [] });
      if (!revoked) setNotice("Выход выполнен. ChatGPT не подтвердил отзыв доступа.");
    }),
    send: (prompt: string, model: string, web: boolean, skills: string[], { clearDraft = true } = {}) => bridge && session?.planEnabled && write("Запуск…", async () => {
      const generation = sequence.current;
      const submittedDraft = draft.trim();
      const target = await ensureChat();
      const requestId = crypto.randomUUID();
      const { runId: nextRun } = await bridge.startRun(target.id, { requestId, prompt, model, web, skills });
      if (clearDraft) setDrafts(previous => ({
        ...previous,
        [emptyChat]: !chat && previous[emptyChat]?.trim() === submittedDraft ? "" : previous[emptyChat] ?? "",
        [target.id]: previous[target.id]?.trim() === submittedDraft ? "" : previous[target.id] ?? "",
      }));
      await followStartedRun(target.id, nextRun, generation);
    }),
    retry: () => {
      const attempt = chat?.retry;
      const settings = attempt?.settings;
      if (!bridge || !session?.planEnabled || !chat || chat.activeRunId || !attempt || !settings ||
          !models.some(model => model.slug === settings.model)) return;
      return write("Повторяю запрос…", async () => {
        const generation = sequence.current;
        const { runId: nextRun } = await bridge.retryRun(chat.id, attempt.runId, crypto.randomUUID());
        await followStartedRun(chat.id, nextRun, generation);
      });
    },
    cancel: () => bridge && runId && void bridge.cancelRun(runId).catch(report),
    attach: () => bridge && write("Добавление файла…", async () => {
      const generation = sequence.current;
      const target = await ensureChat();
      if (await bridge.attachDocument(target.id)) {
        const detail = await bridge.getChat(target.id);
        if (generation === sequence.current) setChat(detail);
      }
    }),
    chooseProjectFolder: () => bridge && !running && write("Подключаю папку…", async () => {
      const generation = sequence.current;
      const target = await ensureChat();
      if (await bridge.chooseProjectFolder(target.id)) {
        const detail = await bridge.getChat(target.id);
        if (generation === sequence.current) setChat(detail);
        await refreshChats();
      }
    }),
    clearProjectFolder: () => bridge && !running && chat?.projectFolder && write("Отключаю папку…", async () => {
      const generation = sequence.current;
      await bridge.clearProjectFolder(chat.id);
      const detail = await bridge.getChat(chat.id);
      if (generation === sequence.current) setChat(detail);
      await refreshChats();
    }),
    resolveProjectEdit,
    openSource: (url: string) => bridge && void bridge.openSource(url).catch(report),
    checkingMcpConnections: activity === mcpCheckActivity,
    refreshMcpConnections: () => bridge && write(mcpCheckActivity, async () => setExtensions(await bridge.extensions())),
    setExtension: (operation: (api: DesktopBridge) => Promise<ExtensionState>) => bridge &&
      write("Сохраняю подключение…", async () => setExtensions(await operation(bridge))),
    previewComponent: (kind: LayoutComponentKind, ready: (result: LayoutComponentDraft) => void) => bridge &&
      write("Готовлю предпросмотр…", async () => ready(await bridge.previewLayoutComponent(kind))),
    proposeLayout: async (prompt: string, model: string, shouldPresent: () => boolean) => {
      if (!bridge || !session?.planEnabled) return;
      setNotice(undefined);
      try {
        const proposal = await bridge.proposeLayout(prompt, model);
        if (shouldPresent()) setPreview(proposal);
      } catch (reason) {
        if (shouldPresent() && detailsOf(reason) !== "Создание черновика отменено.") report(reason);
        throw reason;
      }
    },
    cancelLayoutProposal: async () => {
      if (!bridge) return;
      try { await bridge.cancelLayoutProposal(); }
      catch (reason) { report(reason); throw reason; }
    },
    apply: () => bridge && preview && write("Сохраняю версию…", async () => {
      setLayout(await bridge.applyLayout(preview.id));
      setPreview(undefined);
    }),
    changeLayout: (action: "undo" | "redo" | "reset") => bridge && write("Переключаю версию…", async () => {
      setLayout(await bridge.changeLayout(action));
      setPreview(undefined);
    }),
  };
}

export type ConsoleState = ReturnType<typeof useConsole>;
