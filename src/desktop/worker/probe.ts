import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runAgent } from "../../agent/index.js";
import { createDocumentStore } from "../../documents/index.js";
import type { ToolStep } from "../../shared/contracts.js";
import type { DesktopAgentProbe, DesktopRuntime, DocumentProbe } from "../../shared/desktop.js";

const MAX_FILE_BYTES = 10 * 1024 * 1024;

export function probeRuntime(): Omit<DesktopRuntime, "electron"> {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE orbit_probe USING fts5(value)");
    db.prepare("INSERT INTO orbit_probe (value) VALUES (?)").run("ASCII Орбита");
    const result = db.prepare("SELECT count(*) AS hits FROM orbit_probe WHERE value MATCH ?").get("орбита");
    return { node: process.versions.node, fts5: result?.hits === 1 };
  } finally {
    db.close();
  }
}

async function readDocumentBytes(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("Выберите обычный файл.");
    if (stat.size > MAX_FILE_BYTES) throw new Error("Размер одного файла ограничен 10 МБ.");
    const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_FILE_BYTES + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const result = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!result.bytesRead) break;
      offset += result.bytesRead;
    }
    if (offset > stat.size) throw new Error("Файл изменился во время чтения. Выберите его ещё раз.");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export async function readDocumentFile(filePath: string): Promise<Buffer> {
  return readDocumentBytes(filePath).catch((error: unknown) => {
    if (error instanceof Error && "code" in error) throw new Error("Не удалось открыть выбранный файл.");
    throw error;
  });
}

export async function probeDocument(filePath: string): Promise<DocumentProbe> {
  const bytes = await readDocumentFile(filePath);
  const db = new DatabaseSync(":memory:");
  try {
    const store = createDocumentStore(db);
    const { id, name } = await store.add("probe", basename(filePath), bytes);
    const first = db.prepare(
      "SELECT location, excerpt FROM orbit_document_fragments WHERE document_id = ? ORDER BY rowid LIMIT 1",
    ).get(id);
    if (!first) throw new Error("В индексе не найдено ни одного фрагмента.");
    const excerpt = String(first.excerpt);
    const firstWord = excerpt.match(/[\p{L}\p{N}]+/u)?.[0];
    const hit = firstWord ? store.search("probe", firstWord)[0] : undefined;
    if (firstWord && !hit) throw new Error("FTS5 не вернул проиндексированный фрагмент.");
    return { name, location: hit?.location ?? String(first.location), excerpt: hit?.excerpt ?? excerpt };
  } finally {
    db.close();
  }
}

export async function probeAgent(input: { accessToken: string; model: string }): Promise<DesktopAgentProbe> {
  const db = new DatabaseSync(":memory:");
  try {
    const documents = createDocumentStore(db);
    await documents.add("probe", "Пробный чек-лист.md", Buffer.from(
      "# Пробный чек-лист MyAgent\nИнтерфейс и каталог моделей проверены. Видео и ссылки в README ещё не подготовлены.\n",
    ));
    const tools = new Map<string, ToolStep>();
    const answer = await runAgent({
      ...input,
      prompt: [
        "Найди в приложенном файле «Пробный чек-лист.md», что готово и чего не хватает.",
        "Затем используй веб-поиск, чтобы проверить требования к сдаче по официальному README https://github.com/MAILabs-Education/MyAgent.",
        "Ответь в двух коротких пунктах, приведи цитаты обоих источников.",
      ].join(" "),
      history: [],
      web: true,
      signal: AbortSignal.timeout(120_000),
      searchDocuments: (query) => documents.search("probe", query),
      emit: (event) => {
        if (event.type !== "text.delta") tools.set(event.step.id, event.step);
      },
    });
    return { ...answer, tools: [...tools.values()] };
  } finally {
    db.close();
  }
}
