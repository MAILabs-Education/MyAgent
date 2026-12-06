import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ApiError, ChatMessage, ChatSummary, RunEvent, RunStatus, Source, ToolStep } from "../shared/contracts.js";
import type { DesktopRunSettings, RunRecord } from "../shared/desktop.js";

type ChatRow = { id: string; title: string; updated_at: string };
export type RunRow = {
  id: string;
  chat_id: string;
  owner_id: string;
  status: RunStatus;
  event_id: number;
  error_json: string | null;
};
type DesktopRunInput = { settings: DesktopRunSettings; retryOf?: string };

const toSummary = ({ id, title, updated_at }: ChatRow): ChatSummary => ({ id, title, updatedAt: updated_at });

export function createChatStore(db: DatabaseSync, options: { persistentEvents?: boolean } = {}) {
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chats_by_owner ON chats(owner_id, updated_at);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), owner_id TEXT NOT NULL,
      request_id TEXT NOT NULL, status TEXT NOT NULL, event_id INTEGER NOT NULL DEFAULT 0, error_json TEXT,
      UNIQUE(chat_id, request_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS single_active_run ON runs(chat_id) WHERE status = 'running';
    CREATE TABLE IF NOT EXISTS messages (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      chat_id TEXT NOT NULL REFERENCES chats(id), role TEXT NOT NULL, text TEXT NOT NULL,
      sources_json TEXT NOT NULL, tools_json TEXT NOT NULL, status TEXT
    );
    CREATE INDEX IF NOT EXISTS messages_by_chat ON messages(chat_id, sequence);
  `);

  if (options.persistentEvents) db.exec(`
    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(run_id, seq)
    );
    CREATE TABLE IF NOT EXISTS desktop_run_inputs (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES messages(id),
      settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
      retry_of TEXT REFERENCES runs(id)
    ) STRICT;
  `);

  const insertMessage = db.prepare(`
    INSERT INTO messages (id, chat_id, role, text, sources_json, tools_json, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const writeMessage = (chatId: string, message: ChatMessage) =>
    insertMessage.run(message.id, chatId, message.role, message.text, JSON.stringify(message.sources),
      JSON.stringify(message.tools), message.status ?? null);

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function writeEvent(runId: string, seq: number, event: RunEvent): RunRecord {
    db.prepare("INSERT INTO run_events (run_id, seq, payload) VALUES (?, ?, ?)").run(runId, seq, JSON.stringify(event));
    return { runId, seq, event };
  }

  function events(runId: string, after = 0): RunRecord[] {
    if (!options.persistentEvents) return [];
    type EventRow = { seq: number; payload: string };
    return (db.prepare("SELECT seq, payload FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq")
      .all(runId, after) as EventRow[]).map(({ seq, payload }) => ({ runId, seq, event: JSON.parse(payload) as RunEvent }));
  }

  function finish(run: RunRow, message: ChatMessage, eventId: number, error?: ApiError, commitEffects?: () => string | undefined | void): RunRecord | undefined {
    return transaction(() => {
      if (message.role !== "assistant" || !message.status) throw new Error("Run has no terminal status");
      const result = db.prepare("UPDATE runs SET status = ?, event_id = ?, error_json = ? WHERE id = ? AND status = 'running'")
        .run(message.status, eventId, error ? JSON.stringify(error) : null, run.id);
      if (!result.changes) return undefined;
      writeMessage(run.chat_id, message);
      const canvasTabId = commitEffects?.();
      db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), run.chat_id);
      return options.persistentEvents ? writeEvent(run.id, eventId, {
        type: "run.finished", status: message.status, message, ...(error ? { error } : {}), ...(canvasTabId ? { canvasTabId } : {}),
      }) : undefined;
    });
  }

  const interrupted = db.prepare("SELECT * FROM runs WHERE status = 'running'").all() as unknown as RunRow[];
  for (const run of interrupted) {
    const tools = new Map<string, ToolStep>();
    let text = "";
    for (const { event } of events(run.id)) {
      if (event.type === "text.delta") text += event.delta;
      if (event.type === "tool.started" || event.type === "tool.finished") tools.set(event.step.id, event.step);
    }
    const restoredTools = [...tools.values()].map((tool): ToolStep =>
      tool.status === "running" ? { ...tool, status: "failed" } : tool);
    finish(run, { id: run.id, role: "assistant", text, sources: [], tools: restoredTools, status: "failed" },
      options.persistentEvents ? run.event_id + 1 : 1,
      { code: "interrupted", message: "Приложение перезапустилось во время ответа. Можно отправить запрос снова." });
  }

  return {
    create(ownerId: string): ChatSummary {
      const chat = { id: randomUUID(), title: "Новый диалог", updatedAt: new Date().toISOString() };
      db.prepare("INSERT INTO chats VALUES (?, ?, ?, ?)").run(chat.id, ownerId, chat.title, chat.updatedAt);
      return chat;
    },
    list(ownerId: string): ChatSummary[] {
      return (db.prepare("SELECT id, title, updated_at FROM chats WHERE owner_id = ? ORDER BY updated_at DESC, id")
        .all(ownerId) as ChatRow[]).map(toSummary);
    },
    get(ownerId: string, chatId: string): ChatSummary | undefined {
      const chat = db.prepare("SELECT id, title, updated_at FROM chats WHERE owner_id = ? AND id = ?")
        .get(ownerId, chatId) as ChatRow | undefined;
      return chat && toSummary(chat);
    },
    messages(chatId: string): ChatMessage[] {
      type Row = { id: string; role: ChatMessage["role"]; text: string; sources_json: string; tools_json: string; status: ChatMessage["status"] | null };
      return (db.prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY sequence").all(chatId) as Row[]).map(
        ({ id, role, text, sources_json, tools_json, status }) => ({
          id, role, text, sources: JSON.parse(sources_json) as Source[], tools: JSON.parse(tools_json) as ToolStep[],
          ...(status ? { status } : {}),
        }),
      );
    },
    getRun(ownerId: string, runId: string): RunRow | undefined {
      return db.prepare("SELECT * FROM runs WHERE owner_id = ? AND id = ?").get(ownerId, runId) as RunRow | undefined;
    },
    findRequest(chatId: string, requestId: string): RunRow | undefined {
      return db.prepare("SELECT * FROM runs WHERE chat_id = ? AND request_id = ?").get(chatId, requestId) as RunRow | undefined;
    },
    activeRun(chatId: string): RunRow | undefined {
      return db.prepare("SELECT * FROM runs WHERE chat_id = ? AND status = 'running'").get(chatId) as RunRow | undefined;
    },
    latestRun(ownerId: string, chatId: string): RunRow | undefined {
      return db.prepare("SELECT * FROM runs WHERE owner_id = ? AND chat_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(ownerId, chatId) as RunRow | undefined;
    },
    desktopRunInput(runId: string): (DesktopRunInput & { prompt: string }) | undefined {
      if (!options.persistentEvents) return undefined;
      const row = db.prepare(`
        SELECT input.settings_json, input.retry_of, messages.text AS prompt
        FROM desktop_run_inputs AS input
        JOIN runs ON runs.id = input.run_id
        JOIN messages ON messages.id = input.message_id AND messages.chat_id = runs.chat_id AND messages.role = 'user'
        WHERE input.run_id = ? AND json_valid(input.settings_json)
      `).get(runId) as { settings_json: string; retry_of: string | null; prompt: string } | undefined;
      if (!row) return undefined;
      const settings = JSON.parse(row.settings_json) as Partial<DesktopRunSettings> | null;
      if (!settings || typeof settings.model !== "string" || typeof settings.web !== "boolean" ||
          (settings.skills !== undefined && (!Array.isArray(settings.skills) || settings.skills.some(skill => typeof skill !== "string"))) ||
          (settings.canvasTabId !== undefined && typeof settings.canvasTabId !== "string") ||
          (settings.canvasStateVersion !== undefined && (!Number.isSafeInteger(settings.canvasStateVersion) || settings.canvasStateVersion < 1))) {
        return undefined;
      }
      return { prompt: row.prompt, settings: { model: settings.model, web: settings.web,
        ...(settings.skills === undefined ? {} : { skills: settings.skills }),
        ...(settings.canvasTabId === undefined ? {} : { canvasTabId: settings.canvasTabId }),
        ...(settings.canvasStateVersion === undefined ? {} : { canvasStateVersion: settings.canvasStateVersion }) },
        ...(row.retry_of ? { retryOf: row.retry_of } : {}) };
    },
    start(chat: ChatSummary, ownerId: string, requestId: string, prompt: string, desktop?: DesktopRunInput): RunRow {
      const run: RunRow = { id: randomUUID(), chat_id: chat.id, owner_id: ownerId, status: "running", event_id: options.persistentEvents ? 1 : 0, error_json: null };
      transaction(() => {
        db.prepare("INSERT INTO runs (id, chat_id, owner_id, request_id, status, event_id) VALUES (?, ?, ?, ?, 'running', ?)")
          .run(run.id, chat.id, ownerId, requestId, run.event_id);
        if (options.persistentEvents) writeEvent(run.id, run.event_id, { type: "run.started", runId: run.id });
        const firstMessage = !db.prepare("SELECT 1 FROM messages WHERE chat_id = ? LIMIT 1").get(chat.id);
        const messageId = randomUUID();
        writeMessage(chat.id, { id: messageId, role: "user", text: prompt, sources: [], tools: [] });
        if (desktop) {
          db.prepare("INSERT INTO desktop_run_inputs (run_id, message_id, settings_json, retry_of) VALUES (?, ?, ?, ?)")
            .run(run.id, messageId, JSON.stringify(desktop.settings), desktop.retryOf ?? null);
        }
        const title = firstMessage ? [...prompt.replace(/\s+/gu, " ")].slice(0, 64).join("") : chat.title;
        db.prepare("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?").run(title, new Date().toISOString(), chat.id);
      });
      return run;
    },
    events,
    appendEvent(run: RunRow, event: RunEvent): RunRecord {
      if (!options.persistentEvents) throw new Error("Run event persistence is disabled");
      return transaction(() => {
        const seq = run.event_id + 1;
        const staged = db.prepare("UPDATE runs SET event_id = ? WHERE id = ? AND status = 'running' AND event_id = ?")
          .run(seq, run.id, run.event_id);
        if (!staged.changes) throw new Error("Run event is stale");
        return writeEvent(run.id, seq, event);
      });
    },
    finish,
  };
}
