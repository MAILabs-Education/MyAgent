import assert from "node:assert/strict";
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
