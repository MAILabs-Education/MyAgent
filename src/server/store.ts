import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ApiError, ChatMessage, ChatSummary, RunStatus, Source, ToolStep } from "../shared/contracts.js";

type ChatRow = { id: string; title: string; updated_at: string };
export type RunRow = {
  id: string;
  chat_id: string;
  owner_id: string;
  status: RunStatus;
  event_id: number;
  error_json: string | null;
};

const toSummary = ({ id, title, updated_at }: ChatRow): ChatSummary => ({ id, title, updatedAt: updated_at });

export function createChatStore(db: DatabaseSync) {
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

  function finish(run: RunRow, message: ChatMessage, eventId: number, error?: ApiError) {
    transaction(() => {
      db.prepare("UPDATE runs SET status = ?, event_id = ?, error_json = ? WHERE id = ?")
        .run(message.status!, eventId, error ? JSON.stringify(error) : null, run.id);
      writeMessage(run.chat_id, message);
      db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), run.chat_id);
    });
  }

  const interrupted = db.prepare("SELECT * FROM runs WHERE status = 'running'").all() as unknown as RunRow[];
  for (const run of interrupted) {
    finish(run, { id: run.id, role: "assistant", text: "", sources: [], tools: [], status: "failed" }, 1,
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
    start(chat: ChatSummary, ownerId: string, requestId: string, prompt: string): RunRow {
      const run: RunRow = { id: randomUUID(), chat_id: chat.id, owner_id: ownerId, status: "running", event_id: 0, error_json: null };
      transaction(() => {
        db.prepare("INSERT INTO runs (id, chat_id, owner_id, request_id, status) VALUES (?, ?, ?, ?, 'running')")
          .run(run.id, chat.id, ownerId, requestId);
        const firstMessage = !db.prepare("SELECT 1 FROM messages WHERE chat_id = ? LIMIT 1").get(chat.id);
        writeMessage(chat.id, { id: randomUUID(), role: "user", text: prompt, sources: [], tools: [] });
        const title = firstMessage ? [...prompt.replace(/\s+/gu, " ")].slice(0, 64).join("") : chat.title;
        db.prepare("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?").run(title, new Date().toISOString(), chat.id);
      });
      return run;
    },
    finish,
  };
}
