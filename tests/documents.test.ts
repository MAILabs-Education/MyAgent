import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createDocumentStore } from "../src/documents/index.js";

const text = (value: string) => Buffer.from(value, "utf8");

function makePdf(content: string): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f \n"];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(pdf.length).padStart(10, "0")} 00000 n \n`);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return text(`${pdf}xref\n0 6\n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

test("indexes Markdown and Russian plain text in the current chat only", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  const document = await documents.add("chat-a", "чек-лист.md", text("# Сдача\nЧерновик готов.\nВидео ещё не записано."));
  await documents.add("chat-b", "private.txt", text("Видео с конфиденциальной информацией"));

  assert.deepEqual(documents.list("chat-a"), [document]);
  const sources = documents.search("chat-a", "видео ещё");
  assert.equal(sources.length, 1);
  assert.equal(sources[0].documentId, document.id);
  assert.equal(sources[0].name, "чек-лист.md");
  assert.match(sources[0].location, /1.*3/);
  assert.match(sources[0].excerpt, /Видео ещё не записано/);
  assert.deepEqual(documents.search("chat-a", "конфиденциальной"), []);
  assert.deepEqual(documents.search("chat-a", '"() OR - ?'), []);
});

test("extracts PDF text with page locators and rejects a PDF without text", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  await documents.add("chat", "notes.pdf", makePdf("BT /F1 12 Tf 12 12 Td (Launch checklist) Tj ET"));
  const [source] = documents.search("chat", "checklist");
  assert.match(source.excerpt, /Launch checklist/);
  assert.match(source.location, /1/);
  await assert.rejects(documents.add("chat", "blank.pdf", makePdf("")), { code: "NO_DOCUMENT_TEXT" });
  await assert.rejects(documents.add("chat", "broken.pdf", text("not a PDF")), { code: "INVALID_DOCUMENT" });
  assert.equal(documents.list("chat").length, 1);
});

test("indexes both CSV snapshots as attributed text in the current chat", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  const snapshots = await Promise.all(["portfolio-before.csv", "portfolio-after.csv"].map(async (name) => {
    const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
    return documents.add("portfolio", name, bytes);
  }));
  await documents.add("another-chat", "private.csv", text("issuer,security,value_rub\nPRIVATE,STOCK,1000"));

  const sources = documents.search("portfolio", "issuer");
  assert.deepEqual(new Set(sources.map(({ documentId }) => documentId)), new Set(snapshots.map(({ id }) => id)));
  assert.match(sources.find(({ name }) => name === "portfolio-before.csv")?.excerpt ?? "", /ALPHA,ALPHA-BOND,10000/);
  assert.match(sources.find(({ name }) => name === "portfolio-after.csv")?.excerpt ?? "", /ALPHA,ALPHA-BOND,12000/);
  assert.ok(sources.every(({ location }) => location === "строки 1–7"));
  for (const { id, name } of snapshots) {
    const { source, nextLine } = documents.read("portfolio", name);
    assert.equal(source.excerpt, (await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8")).trimEnd());
    assert.equal(source.documentId, id);
    assert.equal(source.location, "строки 1–7");
    assert.equal(nextLine, null);
  }
  assert.deepEqual(documents.search("portfolio", "PRIVATE"), []);
  assert.throws(() => documents.read("portfolio", "private.csv"), { code: "DOCUMENT_NOT_FOUND" });
  await assert.rejects(documents.add("portfolio", "binary.CSV", Buffer.from([255, 0])), { code: "INVALID_DOCUMENT" });
});

test("reads bounded contiguous physical lines with a cursor and without changing text", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  const lines = ["# Отчёт  ", "", ...Array.from({ length: 83 }, (_, index) => `  строка ${index + 3}  `)];
  await documents.add("chat", "lines.md", text(`\uFEFF${lines.join("\r\n")}\r\n`));

  const first = documents.read("chat", "lines.md");
  assert.equal(first.nextLine, 81);
  assert.equal(first.source.excerpt, lines.slice(0, 80).join("\r\n"));
  assert.equal(first.source.location, "строки 1–80");
  const rest = documents.read("chat", "lines.md", first.nextLine ?? undefined);
  assert.equal(rest.nextLine, null);
  assert.equal(rest.source.excerpt, lines.slice(80).join("\r\n"));
  assert.equal(rest.source.location, "строки 81–85");

  assert.throws(() => documents.read("chat", "lines.md", 86), { code: "INVALID_DOCUMENT_LINE" });
  assert.throws(() => documents.read("chat", "lines.md", 1.5), { code: "INVALID_DOCUMENT_LINE" });
  await documents.add("chat", "long.csv", text(`a,b\n${"a".repeat(8001)},b\n2,b`));
  const page = documents.read("chat", "long.csv");
  assert.equal(page.nextLine, 2);
  assert.equal(page.source.excerpt, "a,b");
  assert.throws(() => documents.read("chat", "long.csv", 2), { code: "DOCUMENT_LINE_TOO_LONG" });
});

test("reads by exact name or current-chat ID when names are ambiguous", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  const first = await documents.add("chat", "Notes.txt", text("Hello."));
  assert.throws(() => documents.read("chat", "notes.txt"), { code: "DOCUMENT_NOT_FOUND" });
  const second = await documents.add("chat", "Notes.txt", text("Another attachment."));
  assert.throws(() => documents.read("chat", "Notes.txt"), { code: "AMBIGUOUS_DOCUMENT_NAME" });
  assert.equal(documents.read("chat", first.id).source.excerpt, "Hello.");
  assert.equal(documents.read("chat", second.id).source.excerpt, "Another attachment.");

  const privateFile = await documents.add("another-chat", "Notes.txt", text("A separate chat."));
  assert.throws(() => documents.read("chat", privateFile.id), { code: "DOCUMENT_NOT_FOUND" });

  await documents.add("chat", "report.pdf", makePdf("BT /F1 12 Tf 12 12 Td (Launch checklist) Tj ET"));
  assert.throws(() => documents.read("chat", "report.pdf"), { code: "UNSUPPORTED_DOCUMENT_READ" });

  db.prepare("INSERT INTO orbit_documents (id, chat_id, name) VALUES (?, ?, ?)").run("old-document", "chat", "older.txt");
  assert.throws(() => documents.read("chat", "older.txt"), { code: "DOCUMENT_TEXT_NOT_STORED" });
});

test("rejects unsafe names, binary text, unsupported types and large files", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  await assert.rejects(documents.add("chat", "../names.txt", text("hello")), { code: "INVALID_DOCUMENT" });
  await assert.rejects(documents.add("chat", "binary.txt", Buffer.from([255, 0])), { code: "INVALID_DOCUMENT" });
  await assert.rejects(documents.add("chat", "photo.png", text("hello")), { code: "UNSUPPORTED_DOCUMENT" });
  await assert.rejects(documents.add("chat", "big.txt", Buffer.alloc(10 * 1024 * 1024 + 1)), { code: "DOCUMENT_TOO_LARGE" });
  assert.deepEqual(documents.list("chat"), []);
});

test("atomically enforces the five-file limit for concurrent uploads", async () => {
  using db = new DatabaseSync(":memory:");
  const documents = createDocumentStore(db);
  const uploads = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
    documents.add("chat", `${index}.txt`, text("hello"))));
  const failures = uploads.filter((result) => result.status === "rejected");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.code, "DOCUMENT_LIMIT");
  assert.equal(documents.list("chat").length, 5);
  assert.equal(documents.search("chat", "hello").length, 5);
});
