import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { DocumentInfo, DocumentSource } from "../shared/contracts.js";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 5;
const FRAGMENT_SIZE = 1200;
const MAX_RESULTS = 5;
const LINE_FRAGMENT = new RegExp(`.{1,${FRAGMENT_SIZE}}`, "gu");

type Fragment = { location: string; excerpt: string };

function documentError(code: string, message: string, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function splitByLine(text: string, locate: (first: number, last: number) => string): Fragment[] {
  const fragments: Fragment[] = [];
  let lines: string[] = [];
  let size = 0;
  let first = 0;
  let last = 0;

  const finish = () => {
    const excerpt = lines.join("\n").trim();
    if (excerpt) fragments.push({ location: locate(first, last), excerpt });
    lines = [];
    size = 0;
  };

  for (const [index, rawLine] of text.split(/\r\n|\n|\r/).entries()) {
    const line = rawLine.trimEnd();
    if (!line && !lines.length) continue;
    const parts = line.length > FRAGMENT_SIZE
      ? line.match(LINE_FRAGMENT) ?? []
      : [line];

    for (const part of parts) {
      if (lines.length && size + part.length + 1 > FRAGMENT_SIZE) finish();
      if (!lines.length) first = index + 1;
      if (part.trim()) last = index + 1;
      lines.push(part);
      size += part.length + 1;
    }
  }

  finish();
  return fragments;
}

function readPlainText(bytes: Buffer): Fragment[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw documentError("INVALID_DOCUMENT", "Текстовый файл должен быть в кодировке UTF-8.");
  }
  if (text.includes("\0")) throw documentError("INVALID_DOCUMENT", "В текстовом файле найдены двоичные данные.");
  return splitByLine(text, (first, last) => first === last ? `строка ${first}` : `строки ${first}–${last}`);
}

async function readPdf(bytes: Buffer): Promise<Fragment[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loading = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true, verbosity: 0 });
  try {
    const pdf = await loading.promise;
    const fragments: Fragment[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map((item) => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("");
        fragments.push(...splitByLine(text, () => `стр. ${number}`));
      } finally {
        page.cleanup();
      }
    }
    return fragments;
  } catch {
    throw documentError("INVALID_DOCUMENT", "Не удалось прочитать PDF. Проверьте, что он открывается без пароля.");
  } finally {
    await loading.destroy();
  }
}

function normalizedText(text: string): string {
  return text.normalize("NFC").toLowerCase().replaceAll("ё", "е");
}

function matchExpression(query: string): string {
  const words = normalizedText(query).match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words)].slice(0, 20).map((word) => `"${word}"*`).join(" OR ");
}

export function createDocumentStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orbit_documents (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orbit_documents_by_chat ON orbit_documents(chat_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS orbit_document_fragments USING fts5(
      document_id UNINDEXED, location UNINDEXED, excerpt UNINDEXED, searchable,
      tokenize = 'unicode61'
    );
  `);

  const addDocument = db.prepare("INSERT INTO orbit_documents (id, chat_id, name) VALUES (?, ?, ?)");
  const addFragment = db.prepare("INSERT INTO orbit_document_fragments (document_id, location, excerpt, searchable) VALUES (?, ?, ?, ?)");
  const listDocuments = db.prepare("SELECT id, name FROM orbit_documents WHERE chat_id = ? ORDER BY rowid");
  const searchDocuments = db.prepare(`
    SELECT fragments.rowid AS id, documents.id AS documentId, documents.name, fragments.location, fragments.excerpt
    FROM orbit_document_fragments AS fragments
    JOIN orbit_documents AS documents ON documents.id = fragments.document_id
    WHERE orbit_document_fragments MATCH ? AND documents.chat_id = ?
    ORDER BY bm25(orbit_document_fragments), fragments.rowid
    LIMIT ?
  `);

  function list(chatId: string): DocumentInfo[] {
    return listDocuments.all(chatId).map((row) => ({ id: String(row.id), name: String(row.name) }));
  }

  return {
    async add(chatId: string, fileName: string, bytes: Buffer): Promise<DocumentInfo> {
      if (!fileName || fileName.length > 255 || /[\x00-\x1f\x7f/\\]/.test(fileName)) {
        throw documentError("INVALID_DOCUMENT", "Некорректное имя файла.");
      }
      if (bytes.length > MAX_FILE_BYTES) {
        throw documentError("DOCUMENT_TOO_LARGE", "Размер одного файла ограничен 10 МБ.", 413);
      }

      const suffix = extname(fileName).toLowerCase();
      if (![".pdf", ".md", ".txt"].includes(suffix)) {
        throw documentError("UNSUPPORTED_DOCUMENT", "Поддерживаются PDF, Markdown и текстовые файлы.", 415);
      }
      const limitError = () => documentError("DOCUMENT_LIMIT", "К одному диалогу можно приложить до пяти файлов.", 409);
      if (list(chatId).length >= MAX_FILES) throw limitError();
      const fragments = suffix === ".pdf" ? await readPdf(bytes) : readPlainText(bytes);
      if (!fragments.length) throw documentError("NO_DOCUMENT_TEXT", "В файле нет текста. Для PDF нужен текстовый слой.");

      const document = { id: randomUUID(), name: fileName };
      db.exec("BEGIN IMMEDIATE");
      try {
        if (list(chatId).length >= MAX_FILES) throw limitError();
        addDocument.run(document.id, chatId, document.name);
        for (const fragment of fragments) {
          addFragment.run(document.id, fragment.location, fragment.excerpt, normalizedText(fragment.excerpt));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return document;
    },

    list,

    search(chatId: string, query: string): DocumentSource[] {
      const match = matchExpression(query);
      if (!match) return [];
      return searchDocuments.all(match, chatId, MAX_RESULTS).map((row) => ({
        type: "document",
        id: String(row.id),
        documentId: String(row.documentId),
        name: String(row.name),
        location: String(row.location),
        excerpt: String(row.excerpt),
      }));
    },
  };
}
