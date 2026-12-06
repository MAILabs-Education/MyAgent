import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runAgent, type AgentRunInput } from "../../agent/index.js";
import { agentError, AgentProviderError } from "../../agent/provider.js";
import { createDocumentStore } from "../../documents/index.js";
import { failure } from "../../server/runs.js";
import { createChatStore, type RunRow } from "../../server/store.js";
import type { CanvasChatState, CanvasDraft, PortfolioRefreshSource } from "../../shared/canvas.js";
import type { ApiError, ChatMessage, ChatSummary, ProjectEditDraft, RunEvent, ToolStep } from "../../shared/contracts.js";
import type { DesktopChatDetail, DesktopChatSummary, DesktopRetry, DesktopRunRequest, RunRecord } from "../../shared/desktop.js";
import type { OrbitExternalTool } from "../../shared/extensions.js";
import { authorCanvas, canvasAuthorTimeoutMs } from "../canvas/author.js";
import { CanvasDataConflict, createCanvasStore } from "../canvas/store.js";
import { readDocumentFile } from "./probe.js";
import { createProjectFiles, ProjectFileError, type PreparedProjectEdit, type ProjectRoot } from "./project-files.js";
import { projectTools } from "./project-tools.js";

type Options = {
  publish(ownerId: string, record: RunRecord): void;
  agentContext(ownerId: string, selected: string[] | undefined, signal: AbortSignal): Promise<{
    instructions: string;
    tools: OrbitExternalTool[];
    portfolioSources?: PortfolioRefreshSource[];
  }>;
  generate?: typeof runAgent;
  profilePath?: string;
};

const cancelled = Symbol("cancelled");
const timeout = Symbol("timeout");
const maxProjectEdits = 8;
type ProjectEdit = { id: string; prepared: PreparedProjectEdit };
type HistoryRow = { id: string; title: string; updated_at: string; pinned: 0 | 1 } &
  (ProjectRoot | { path: null; name: null; dev: null; ino: null });

function containsPath(directory: string, entry: string) {
  const path = relative(directory, entry);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function retryable(run: RunRow | undefined): run is RunRow {
  return run?.status === "failed" || run?.status === "cancelled";
}

function retryError(json: string | null): ApiError | undefined {
  if (!json) return undefined;
  try {
    const error = JSON.parse(json) as Partial<ApiError> | null;
    if (error && typeof error.code === "string" && typeof error.message === "string") {
      return { code: error.code, message: error.message };
    }
  } catch { /* Older or damaged metadata must not prevent reading the chat. */ }
}

async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  const onAbort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try { return await Promise.race([work(), interrupted.promise]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

export function createWorkspace(database: string, { publish, agentContext, generate = runAgent, profilePath }: Options) {
  const db = new DatabaseSync(database);
  const store = createChatStore(db, { persistentEvents: true });
  const documents = createDocumentStore(db);
  const canvas = createCanvasStore(db);
  const active = new Map<string, { ownerId: string; abort: AbortController; completion: Promise<void> }>();
  const projectWrites = new Map<string, { ownerId: string; chatId: string; abort: AbortController; completion: Promise<void> }>();
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_pins (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS chat_project_folders (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      path TEXT NOT NULL, name TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS chat_project_edits (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chat_project_folders(chat_id) ON DELETE CASCADE,
      patch_json TEXT NOT NULL CHECK (json_valid(patch_json))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS chat_project_edits_by_chat ON chat_project_edits(chat_id);
    CREATE TRIGGER IF NOT EXISTS discard_edits_on_project_change
      AFTER UPDATE OF path, dev, ino ON chat_project_folders
      WHEN old.path != new.path OR old.dev != new.dev OR old.ino != new.ino
      BEGIN DELETE FROM chat_project_edits WHERE chat_id = new.chat_id; END;
  `);
  const history = db.prepare(`
    SELECT c.id, c.title, c.updated_at, pin.chat_id IS NOT NULL AS pinned, f.path, f.name, f.dev, f.ino
    FROM chats c
    LEFT JOIN chat_pins pin ON pin.chat_id = c.id
    LEFT JOIN chat_project_folders f ON f.chat_id = c.id
    WHERE c.owner_id = ?
    ORDER BY c.updated_at DESC, c.id
  `);
  const pin = db.prepare("INSERT INTO chat_pins (chat_id) VALUES (?) ON CONFLICT(chat_id) DO NOTHING");
  const unpin = db.prepare("DELETE FROM chat_pins WHERE chat_id = ?");
  const selectProject = db.prepare("SELECT path, name, dev, ino FROM chat_project_folders WHERE chat_id = ?");
  const putProject = db.prepare(`INSERT INTO chat_project_folders (chat_id, path, name, dev, ino) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET path = excluded.path, name = excluded.name, dev = excluded.dev, ino = excluded.ino`);
  const deleteProject = db.prepare("DELETE FROM chat_project_folders WHERE chat_id = ?");
  const listEdits = db.prepare("SELECT id, patch_json FROM chat_project_edits WHERE chat_id = ? ORDER BY rowid");
  const selectEdit = db.prepare("SELECT patch_json FROM chat_project_edits WHERE chat_id = ? AND id = ?");
  const insertEdit = db.prepare("INSERT INTO chat_project_edits (id, chat_id, patch_json) VALUES (?, ?, ?)");
  const deleteEdit = db.prepare("DELETE FROM chat_project_edits WHERE chat_id = ? AND id = ?");
  const knownSource = db.prepare(`
    SELECT 1
    FROM messages JOIN chats ON messages.chat_id = chats.id, json_each(messages.sources_json) AS source
    WHERE chats.owner_id = ? AND json_extract(source.value, '$.type') = 'web' AND json_extract(source.value, '$.url') = ?
    LIMIT 1
  `);

  function broadcast(ownerId: string, record: RunRecord) {
    try { publish(ownerId, record); }
    catch { /* The renderer can replay committed events after reconnecting. */ }
  }

  function chatByOwner(ownerId: string, chatId: string): ChatSummary {
    const chat = store.get(ownerId, chatId);
    if (!chat) throw new Error("Диалог не найден.");
    return chat;
  }

  function detail(ownerId: string, chat: ChatSummary): DesktopChatDetail {
    const project = selectProject.get(chat.id) as ProjectRoot | undefined;
    const projectEdits = edits(chat.id).map(({ id, prepared: { path, before, after, startLine } }): ProjectEditDraft => ({
      id, path, before, after, startLine,
    }));
    const canvasDrafts = canvas.draftRefs(ownerId, chat.id);
    const latest = store.latestRun(ownerId, chat.id);
    let retry: DesktopRetry | undefined;
    if (retryable(latest)) {
      const input = store.desktopRunInput(latest.id);
      const error = retryError(latest.error_json);
      retry = {
        runId: latest.id,
        ...(input ? { settings: input.settings } : {}),
        ...(error ? { error } : {}),
      };
    }
    return {
      ...chat,
      documents: documents.list(chat.id),
      messages: store.messages(chat.id),
      activeRunId: latest?.status === "running" ? latest.id : undefined,
      ...(retry ? { retry } : {}),
      ...(project ? { projectFolder: { name: project.name } } : {}),
      ...(projectEdits.length ? { projectEdits } : {}),
      ...(Object.keys(canvasDrafts).length ? { canvasDrafts } : {}),
    };
  }

  function edits(chatId: string): ProjectEdit[] {
    return (listEdits.all(chatId) as { id: string; patch_json: string }[]).map(({ id, patch_json }) => ({
      id, prepared: JSON.parse(patch_json) as PreparedProjectEdit,
    }));
  }

  function requireIdleProjectChat(chatId: string) {
    if ([...projectWrites.values()].some(write => write.chatId === chatId)) throw new Error("Дождитесь применения правки.");
  }

  function isProfileFolder(project: ProjectRoot) {
    return Boolean(profilePath && (containsPath(profilePath, project.path) || containsPath(project.path, profilePath)));
  }

  function changeProjectFolder(ownerId: string, chatId: string, folder?: ProjectRoot) {
    chatByOwner(ownerId, chatId);
    requireIdleProjectChat(chatId);
    if (store.activeRun(chatId)) throw new Error("Остановите ответ, чтобы изменить рабочую папку.");
    if (folder && isProfileFolder(folder)) throw new Error("Выберите рабочую папку вне хранилища Orbit.");
    if (folder) putProject.run(chatId, folder.path, folder.name, folder.dev, folder.ino);
    else deleteProject.run(chatId);
  }

  async function applyProjectEdit(ownerId: string, chatId: string, id: string) {
    chatByOwner(ownerId, chatId);
    requireIdleProjectChat(chatId);
    if (store.activeRun(chatId)) throw new Error("Остановите ответ, чтобы применить правку.");
    const row = selectEdit.get(chatId, id) as { patch_json: string } | undefined;
    const project = selectProject.get(chatId) as ProjectRoot | undefined;
    if (!row || !project) throw new Error("Черновик правки недоступен.");
    if (isProfileFolder(project)) throw new Error("Выберите рабочую папку вне хранилища Orbit.");
    const key = JSON.stringify([project.dev, project.ino]);
    if (projectWrites.has(key)) throw new Error("Дождитесь применения другой правки в этой папке.");
    const abort = new AbortController();
    const prepared = JSON.parse(row.patch_json) as PreparedProjectEdit;
    const completion = Promise.resolve().then(async () => {
      await createProjectFiles(project).applyEdit(prepared, abort.signal);
      deleteEdit.run(chatId, id);
    }).finally(() => projectWrites.delete(key));
    projectWrites.set(key, { ownerId, chatId, abort, completion });
    await completion;
  }

  function discardProjectEdit(ownerId: string, chatId: string, id: string) {
    chatByOwner(ownerId, chatId);
    requireIdleProjectChat(chatId);
    if (!deleteEdit.run(chatId, id).changes) throw new Error("Черновик правки недоступен.");
  }

  function context(chatId: string): AgentRunInput["history"] {
    const pairs = [];
    let user: ChatMessage | undefined;
    for (const message of store.messages(chatId)) {
      if (message.role === "user") user = message;
      else {
        if (user && message.status === "completed") pairs.push([user, message]);
        user = undefined;
      }
    }
    const selected: AgentRunInput["history"] = [];
    let size = 0;
    for (const pair of pairs.slice(-16).reverse()) {
      size += pair.reduce((total, message) => total + message.text.length, 0);
      if (size > 64_000) break;
      selected.unshift(...pair.map(({ role, text }) => ({ role, text })));
    }
    return selected;
  }

  function start(ownerId: string, chatId: string, accessToken: string, input: DesktopRunRequest,
    retry?: { runId: string; canvasStateVersion?: number }) {
    const chat = chatByOwner(ownerId, chatId);
    const { requestId, prompt, model, web, canvasTabId } = input;
    const previous = store.findRequest(chatId, requestId);
    if (previous) return { runId: previous.id };
    if (store.activeRun(chatId)) throw new Error("В этом диалоге уже есть активный ответ.");
    requireIdleProjectChat(chatId);
    const canvasStateVersion = canvasTabId === undefined ? undefined : canvas.readTabData(ownerId, canvasTabId).stateVersion;
    const schemaChanged = "Формат данных вкладки изменился. Отправьте запрос заново.";
    if (retry && canvasTabId && retry.canvasStateVersion !== canvasStateVersion) throw new CanvasDataConflict(schemaChanged);
    const availableTabs = new Map(canvas.read(ownerId).design.tabs.filter(tab => !tab.legacyPanel && !tab.nativeComponent)
      .map(({ id, title, dataKind, stateVersion }) => [id, { id, title, dataKind, stateVersion }]));

    const skills = input.skills === undefined ? undefined : [...input.skills];
    const history = context(chatId);
    const attachments = documents.list(chatId);
    const project = selectProject.get(chatId) as ProjectRoot | undefined;
    const existing = project ? edits(chatId) : [];
    const proposed: ProjectEdit[] = [];
    const run = store.start(chat, ownerId, requestId, prompt, {
      settings: { model, web, skills, canvasTabId, canvasStateVersion }, retryOf: retry?.runId,
    });
    const abort = new AbortController();
    const tools = new Map<string, ToolStep>();
    let canvasDraft: CanvasDraft | undefined;
    const canvasReads = new Map<string, CanvasChatState>();
    let canvasUpdate: ReturnType<typeof canvas.prepareTabData> | undefined;
    let text = "";
    let delta = "";
    let deltaTimer: ReturnType<typeof setTimeout> | undefined;
    let persistenceError: unknown;

    function findCanvas(tabId?: string) {
      const tab = availableTabs.get(canvasTabId ?? tabId ?? "");
      if (!tab) throw new CanvasDataConflict("Холст недоступен.");
      return tab;
    }

    function stageEdit(prepared: PreparedProjectEdit) {
      abort.signal.throwIfAborted();
      if (existing.length + proposed.length >= maxProjectEdits) {
        throw new ProjectFileError("В диалоге уже восемь черновиков. Просмотрите или отклоните их перед новой правкой.");
      }
      if ([...existing, ...proposed].some(item => item.prepared.path === prepared.path)) {
        throw new ProjectFileError("Для этого файла уже есть черновик. Просмотрите его перед новой правкой.");
      }
      const id = randomUUID();
      proposed.push({ id, prepared });
      return id;
    }

    function send(event: RunEvent) {
      const record = store.appendEvent(run, event);
      run.event_id = record.seq;
      broadcast(ownerId, record);
    }

    function flush() {
      if (deltaTimer) clearTimeout(deltaTimer);
      deltaTimer = undefined;
      if (!delta) return;
      send({ type: "text.delta", delta });
      delta = "";
    }

    async function execute() {
      let limit = setTimeout(() => abort.abort(timeout), 120_000).unref();
      let problem: ApiError | undefined;
      const message: ChatMessage = { id: run.id, role: "assistant", text: "", sources: [], tools: [], status: "failed" };
      try {
        const answer = await untilAborted(abort.signal, async () => {
          const extensions = await agentContext(ownerId, skills, abort.signal);
          abort.signal.throwIfAborted();
          return generate({
            accessToken, prompt, web, model, history,
            signal: abort.signal,
            searchDocuments: (query) => documents.search(chatId, query),
            ...(attachments.length ? {
              attachments, readDocument: (nameOrId, startLine) => documents.read(chatId, nameOrId, startLine),
            } : {}),
            ...(availableTabs.size === 0 ? {} : { canvasData: {
              ...(canvasTabId === undefined ? { list() {
                abort.signal.throwIfAborted();
                return [...availableTabs.values()].map(({ id, title, dataKind }) => ({ id, title, dataKind }));
              } } : {}),
              read(tabId?: string, includeSource = false) {
                abort.signal.throwIfAborted();
                const tab = findCanvas(tabId);
                const current = canvas.readTabData(ownerId, tab.id);
                if (current.stateVersion !== tab.stateVersion) throw new CanvasDataConflict(schemaChanged);
                canvasReads.set(tab.id, current);
                if (!includeSource) return current;
                const source = canvas.read(ownerId).design.tabs.find(candidate => candidate.id === tab.id);
                if (!source || source.stateVersion !== current.stateVersion) throw new CanvasDataConflict(schemaChanged);
                const { html, css, js } = source;
                return { ...current, source: { html, css, js } };
              },
              update(expectedVersion: number, value: unknown, tabId?: string) {
                abort.signal.throwIfAborted();
                const tab = findCanvas(tabId);
                const previousRead = canvasReads.get(tab.id);
                if (!previousRead || previousRead.version !== expectedVersion) {
                  throw new Error("Сначала прочитайте актуальные данные вкладки.");
                }
                if (canvasUpdate) throw new Error("Обновление данных уже подготовлено для этого ответа.");
                canvasUpdate = canvas.prepareTabData(ownerId, tab.id, previousRead.stateVersion, expectedVersion, value);
              },
            } }),
            async authorInterface(signal) {
              signal.throwIfAborted();
              clearTimeout(limit);
              // Let the authoring deadline fire first so the model timeout is reported in the chat.
              limit = setTimeout(() => abort.abort(timeout), canvasAuthorTimeoutMs + 15_000).unref();
              const { rev, design } = canvas.read(ownerId);
              const tabs = design.tabs.map(tab => ({ ...tab, minNewStateVersion: canvas.tabStateVersionFloor(ownerId, tab.id) }));
              const result = await authorCanvas({
                accessToken, model, request: prompt, design: { ...design, tabs }, signal,
                portfolioSources: extensions.portfolioSources,
                checkRevision() {
                  if (canvas.read(ownerId).rev !== rev) {
                    throw agentError("CANVAS_DRAFT_STALE", "Интерфейс изменился во время подготовки черновика. Отправьте запрос ещё раз.", 409);
                  }
                },
                prepareDraft: (operations, summary) => canvas.prepare(ownerId, rev, operations, summary, extensions.portfolioSources),
              });
              signal.throwIfAborted();
              canvasDraft = result.draft;
              return { status: result.status, summary: result.summary };
            },
            skillInstructions: extensions.instructions,
            externalTools: extensions.tools,
            ...(project && !isProfileFolder(project) ? { projectTools: projectTools(project, stageEdit) } : {}),
            emit(event) {
              if (abort.signal.aborted) return;
              if (event.type === "text.delta") {
                text += event.delta;
                delta += event.delta;
                deltaTimer ??= setTimeout(() => {
                  try { flush(); } catch (reason) { persistenceError = reason; abort.abort(reason); }
                }, 45);
              } else {
                flush();
                tools.set(event.step.id, event.step);
                send(event);
              }
            },
          });
        });
        abort.signal.throwIfAborted();
        Object.assign(message, answer, { status: "completed" });
      } catch (reason) {
        message.text = text;
        if (abort.signal.reason === cancelled) message.status = "cancelled";
        else if (abort.signal.reason === timeout) problem = {
          code: "timeout", message: "Достигнуто время ожидания. Разбейте запрос на несколько шагов.",
        };
        else if (!persistenceError) {
          problem = failure(reason);
          if (reason instanceof AgentProviderError) {
            problem = { code: reason.code.toLowerCase(), message: reason.message };
          }
        }
      } finally {
        clearTimeout(limit);
        try { flush(); } catch (reason) { persistenceError = reason; }
      }
      message.tools = [...tools.values()].map((tool) => tool.status === "running" ? { ...tool, status: "failed" } : tool);
      if (persistenceError) {
        message.status = "failed";
        problem = { code: "storage_failed", message: "Не удалось записать ответ в локальную историю." };
      }
      try {
        let terminal: RunRecord | undefined;
        try {
          terminal = store.finish(run, message, run.event_id + 1, problem,
            message.status === "completed" && (proposed.length || canvasDraft || canvasUpdate) ? () => {
              for (const { id, prepared } of proposed) insertEdit.run(id, chatId, JSON.stringify(prepared));
              if (canvasDraft) canvas.commitDraft(ownerId, chatId, run.id, canvasDraft);
              return canvasUpdate ? canvas.commitTabData(ownerId, canvasUpdate) : undefined;
            } : undefined);
        } catch (reason) {
          if (!(reason instanceof CanvasDataConflict)) throw reason;
          const error = { code: "canvas_data_conflict", message: reason.message };
          const failed: ChatMessage = { ...message, status: "failed", text: error.message, sources: [],
            tools: message.tools.map(step => step.tool === "canvas.update" ? { ...step, status: "failed" } : step) };
          terminal = store.finish(run, failed, run.event_id + 1, error);
        }
        if (terminal) broadcast(ownerId, terminal);
      } catch {
        broadcast(ownerId, {
          runId: run.id,
          seq: run.event_id + 1,
          event: { type: "run.finished", status: "failed", error: { code: "storage_failed", message: "Не удалось записать ответ в локальную историю." } },
        });
      }
    }

    const completion = Promise.resolve().then(execute).finally(() => active.delete(run.id));
    active.set(run.id, { ownerId, abort, completion });
    broadcast(ownerId, { runId: run.id, seq: run.event_id, event: { type: "run.started", runId: run.id } });
    return { runId: run.id };
  }

  function retry(ownerId: string, chatId: string, runId: string, accessToken: string, requestId: string): { runId: string } {
    chatByOwner(ownerId, chatId);
    const previous = store.findRequest(chatId, requestId);
    if (previous) {
      if (previous.owner_id !== ownerId || store.desktopRunInput(previous.id)?.retryOf !== runId) {
        throw new Error("Этот идентификатор запроса уже занят.");
      }
      return { runId: previous.id };
    }
    const original = store.latestRun(ownerId, chatId);
    if (!retryable(original) || original.id !== runId) {
      throw new Error("Можно повторить только последний остановленный или прерванный ответ.");
    }
    const input = store.desktopRunInput(runId);
    if (!input) throw new Error("Параметры ответа не сохранены. Скопируйте запрос и отправьте его снова.");
    const { canvasStateVersion, ...settings } = input.settings;
    return start(ownerId, chatId, accessToken, { requestId, prompt: input.prompt, ...settings }, { runId, canvasStateVersion });
  }

  return {
    canvas,
    list(ownerId: string): DesktopChatSummary[] {
      return (history.all(ownerId) as HistoryRow[]).map(({ id, title, updated_at, pinned, path, name, dev, ino }) => ({
        id, title, updatedAt: updated_at, ...(pinned ? { pinned: true } : {}),
        ...(path === null ? {} : { project: {
          id: createHash("sha256").update(JSON.stringify([ownerId, path, dev, ino])).digest("base64url"),
          name,
        } }),
      }));
    },
    setChatPinned(ownerId: string, chatId: string, pinned: boolean) {
      chatByOwner(ownerId, chatId);
      (pinned ? pin : unpin).run(chatId);
    },
    create(ownerId: string) { return detail(ownerId, store.create(ownerId)); },
    get(ownerId: string, chatId: string) { return detail(ownerId, chatByOwner(ownerId, chatId)); },
    changeProjectFolder,
    applyProjectEdit,
    discardProjectEdit,
    async attach(ownerId: string, chatId: string, filePath: string) {
      chatByOwner(ownerId, chatId);
      const bytes = await readDocumentFile(filePath);
      return documents.add(chatId, basename(filePath), bytes);
    },
    start(ownerId: string, chatId: string, accessToken: string, input: DesktopRunRequest) {
      return start(ownerId, chatId, accessToken, input);
    },
    retry,
    cancel(ownerId: string, runId: string) {
      if (!store.getRun(ownerId, runId)) throw new Error("Запуск не найден.");
      active.get(runId)?.abort.abort(cancelled);
    },
    cancelOwner(ownerId: string, disconnect = false) {
      for (const run of active.values()) if (run.ownerId === ownerId) run.abort.abort(cancelled);
      if (disconnect) for (const write of projectWrites.values()) {
        if (write.ownerId === ownerId) write.abort.abort(new Error("Аккаунт Orbit изменился."));
      }
    },
    events(ownerId: string, runId: string, after = 0) {
      if (!store.getRun(ownerId, runId)) throw new Error("Запуск не найден.");
      return store.events(runId, after);
    },
    hasSource(ownerId: string, url: string) { return Boolean(knownSource.get(ownerId, url)); },
    async close() {
      for (const run of active.values()) run.abort.abort(cancelled);
      for (const write of projectWrites.values()) write.abort.abort(new Error("Orbit завершает работу."));
      await Promise.allSettled([...active.values(), ...projectWrites.values()].map((operation) => operation.completion));
      db.close();
    },
  };
}
