import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse } from "node:path";
import { z } from "zod";

export type ProjectRoot = { path: string; name: string; dev: string; ino: string };
export type ProjectEditInput = { path: string; before: string | null; after: string };

export class ProjectFileError extends Error {
  constructor(message: string, readonly kind: "root" | "path" | "file" | "size" = "file") { super(message); }
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_SCANNED_ENTRIES = 1500;
const MAX_DIRECTORY_ENTRIES = 1000;
const MAX_LISTED_ENTRIES = 150;
const MAX_MATCHES = 40;
const MAX_PATH_BYTES = 2048;
const MAX_DEPTH = 24;
const DEFAULT_LINES = 80;
const MAX_LINES = 200;
const MAX_EDIT_CHARS = 12_000;
const invalidText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

const ignored = new Set(["node_modules", "vendor", "bower_components", "deps", "third_party", "dist", "build", "target",
  "coverage", "pods", "venv", "__pycache__"]);
const macPackage = /\.(?:app|framework|bundle)$/iu;
const secret = /(?:^|[_. -])(?:secrets?|credentials?|private[-_ ]?keys?|access[-_ ]?tokens?|api[-_ ]?keys?|passwords?|env)(?=$|[_. -])/iu;
const secretFiles = /^(?:(?:auth|tokens?|service[-_ ]?accounts?)\.(?:json|ya?ml|toml|ini|txt)|kubeconfig)$/iu;
const deniedExtensions = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|png|jpe?g|gif|webp|heic|ico|pdf|zip|gz|bz2|xz|7z|rar|tar|dmg|sqlite3?|db|mp[34]|mov|wav|woff2?|ttf|bin|exe|so|dylib|o|a|pyc|class|wasm)$/iu;

function insideMacPackage(path: string) { return path.split("/").some(part => macPackage.test(part)); }

function safeName(name: string) {
  return Boolean(name && !name.startsWith(".") && !/[\\/:\x00-\x1f\x7f]/u.test(name) &&
    !ignored.has(name.toLowerCase()) && !macPackage.test(name) && !secret.test(name) && !secretFiles.test(name) && !deniedExtensions.test(name) &&
    !/^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-]|$)/iu.test(name));
}

function rootError() { return new ProjectFileError("Папка проекта недоступна или была заменена. Выберите её заново.", "root"); }
function pathError() { return new ProjectFileError("Укажите относительный путь к доступному файлу или папке проекта.", "path"); }
function fileError() { return new ProjectFileError("Файл или папка проекта недоступны либо изменились. Повторите запрос."); }
function sizeError() { return new ProjectFileError("Размер файла превышает 256 КБ.", "size"); }
function staleEdit() { return new ProjectFileError("Файл, папка или черновик изменились. Подготовьте новый черновик правки."); }
function existingTarget() { return new ProjectFileError("Файл уже существует. Подготовьте новый черновик правки."); }

const editFields = {
  path: z.string().max(MAX_PATH_BYTES),
  before: z.string().min(1).max(MAX_EDIT_CHARS).nullable(),
  after: z.string().max(MAX_EDIT_CHARS),
};
const editInputSchema = z.strictObject(editFields);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const numericId = z.string().regex(/^\d{1,32}$/u);
const time = z.string().regex(/^-?\d{1,32}$/u);
const identitySchema = z.strictObject({ dev: numericId, ino: numericId });
const snapshotSchema = z.strictObject({
  root: hash,
  parents: z.array(identitySchema).min(1).max(MAX_DEPTH),
  target: z.strictObject({
    ...identitySchema.shape,
    mtime: time,
    ctime: time,
    mode: z.number().int().min(0).max(0o777),
    content: hash,
  }).nullable(),
});
const preparedEditSchema = z.strictObject({
  ...editFields, startLine: z.number().int().positive(), version: z.literal(1), snapshot: snapshotSchema, digest: hash,
});

export type PreparedProjectEdit = Readonly<z.infer<typeof preparedEditSchema>>;

function sha256(data: string | Buffer) { return createHash("sha256").update(data).digest("hex"); }

function editDigest(draft: Omit<PreparedProjectEdit, "digest">) {
  return sha256(JSON.stringify([draft.version, draft.path, draft.before, draft.after, draft.startLine, draft.snapshot]));
}

function editInput(input: ProjectEditInput) {
  const parsed = editInputSchema.safeParse(input);
  if (!parsed.success) throw new ProjectFileError("Укажите путь и точные фрагменты правки до 12 000 символов каждый.");
  for (const text of [parsed.data.before, parsed.data.after]) {
    if (text !== null && (!text.isWellFormed() || invalidText.test(text) || text.includes("\uFEFF"))) {
      throw new ProjectFileError("Используйте обычный текст UTF-8 в черновике правки.");
    }
  }
  return parsed.data;
}

function decodeText(data: Buffer, preserveBOM = false) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveBOM }).decode(data); }
  catch { throw new ProjectFileError("Поддерживаются только текстовые файлы UTF-8."); }
  if (invalidText.test(text)) throw new ProjectFileError("Поддерживаются только текстовые файлы UTF-8.");
  return text;
}

function normalizeLines(text: string) { return text.replace(/\r\n?/gu, "\n"); }

function originalOffset(text: string, offset: number) {
  let raw = 0;
  for (let logical = 0; logical < offset; logical++) {
    if (text[raw] === "\r" && text[raw + 1] === "\n") raw++;
    raw++;
  }
  return raw;
}

function replacement(original: string, before: string, after: string) {
  const visible = normalizeLines(original);
  const fragment = normalizeLines(before);
  const match = visible.indexOf(fragment);
  if (match < 0 || visible.indexOf(fragment, match + 1) !== -1) {
    throw new ProjectFileError("Исходный фрагмент должен встречаться в файле ровно один раз.");
  }
  const start = originalOffset(original, match);
  const end = originalOffset(original, match + fragment.length);
  const actual = original.slice(start, end);
  const endings = actual.match(/\r\n|\r|\n/gu) ?? [];
  const defaultEnding = endings.at(-1) ?? original.slice(end).match(/\r\n|\r|\n/u)?.[0]
    ?? original.match(/\r\n|\r|\n/u)?.[0] ?? "\n";
  let line = 0;
  const edited = normalizeLines(after).replace(/\n/gu, () => endings[line++] ?? defaultEnding);
  if (actual === edited) throw new ProjectFileError("Новый фрагмент совпадает с исходным. Укажите изменение.");
  if (actual.length > MAX_EDIT_CHARS || edited.length > MAX_EDIT_CHARS) {
    throw new ProjectFileError("Фрагмент правки превышает 12 000 символов.");
  }
  return {
    before: actual, after: edited, startLine: visible.slice(0, match).split("\n").length,
    updated: original.slice(0, start) + edited + original.slice(end),
  };
}

export async function approveProjectRoot(path: string): Promise<ProjectRoot> {
  const invalid = () => new ProjectFileError("Выберите отдельную папку проекта.", "root");
  try {
    if (!isAbsolute(path) || path.includes("\0")) throw invalid();
    const selected = await lstat(path.replace(/\/+$/u, "") || path, { bigint: true });
    if (!selected.isDirectory()) throw invalid();
    const canonical = await realpath(path);
    if (canonical === parse(canonical).root || canonical === await realpath(homedir()) || insideMacPackage(canonical)) throw invalid();
    const checked = await lstat(canonical, { bigint: true });
    if (!checked.isDirectory() || !sameIdentity(selected, checked)) throw invalid();
    return { path: canonical, name: basename(canonical), dev: String(checked.dev), ino: String(checked.ino) };
  } catch { throw invalid(); }
}

function pathParts(path: string | undefined, allowRoot: boolean): string[] {
  if (allowRoot && (path === undefined || path === "" || path === ".")) return [];
  if (typeof path !== "string" || Buffer.byteLength(path) > MAX_PATH_BYTES) throw pathError();
  const parts = path.split("/");
  if (parts.length > MAX_DEPTH || parts.some(part => !safeName(part))) throw pathError();
  return parts;
}

function sameIdentity(left: BigIntStats, right: BigIntStats) { return left.dev === right.dev && left.ino === right.ino; }
function sameFile(left: BigIntStats, right: BigIntStats) {
  return right.isFile() && right.nlink === 1n && sameIdentity(left, right) && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

type Entry = { path: string; stats: BigIntStats; chain: BigIntStats[] };
function sameChain(left: Entry, right: Entry) {
  return left.chain.length === right.chain.length && left.chain.every((stats, index) => sameIdentity(stats, right.chain[index]));
}

function linesOf(text: string) {
  const lines = text.split(/\r\n?|\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function encodedSize(input: unknown) { return Buffer.byteLength(JSON.stringify(input)); }
function shorten(text: string, jsonBytes: number) {
  if (encodedSize(text) - 2 <= jsonBytes) return text;
  // JSON can escape a quote, backslash, or tab with two bytes. Decoding the prefix drops a partial UTF-8 character.
  const prefix = Buffer.from(text).subarray(0, Math.floor((jsonBytes - 3) / 2));
  return new TextDecoder().decode(prefix, { stream: true }) + "…";
}

type Scan = { entries: number; bytes: number; truncated: boolean };
const scan = (): Scan => ({ entries: 0, bytes: 0, truncated: false });

export function createProjectFiles(root: ProjectRoot) {
  async function pinRoot(signal: AbortSignal) {
    signal.throwIfAborted();
    if (insideMacPackage(root.path)) throw rootError();
    try {
      const current = await lstat(root.path, { bigint: true });
      if (!current.isDirectory() || String(current.dev) !== root.dev || String(current.ino) !== root.ino ||
          await realpath(root.path) !== root.path) throw rootError();
      return current;
    } catch { signal.throwIfAborted(); throw rootError(); }
  }

  async function inspect(parts: string[], signal: AbortSignal): Promise<Entry> {
    const directory = await pinRoot(signal);
    let path = root.path;
    let stats = directory;
    const chain = [directory];
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      path = join(path, part);
      stats = await lstat(path, { bigint: true });
      if (stats.dev !== directory.dev || (!stats.isDirectory() &&
          (index < parts.length - 1 || !stats.isFile() || stats.nlink !== 1n))) throw pathError();
      chain.push(stats);
    }
    if (parts.length && await realpath(path) !== path) throw pathError();
    signal.throwIfAborted();
    return { path, stats, chain };
  }

  async function operation<T>(signal: AbortSignal, work: () => Promise<T>, checkAfter = true): Promise<T> {
    try {
      const result = await work();
      if (checkAfter) await pinRoot(signal);
      return result;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProjectFileError) throw error;
      await pinRoot(signal);
      throw fileError();
    }
  }

  async function fileBytes(parts: string[], entry: Entry, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!entry.stats.isFile() || entry.stats.nlink !== 1n) throw pathError();
    if (entry.stats.size > MAX_FILE_BYTES) throw sizeError();
    const handle = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!sameFile(entry.stats, opened) || !sameChain(entry, await inspect(parts, signal))) throw fileError();
      const bytes = Buffer.alloc(Number(opened.size) + 1);
      let total = 0;
      while (total < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, total, Math.min(64 * 1024, bytes.length - total), total);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== Number(opened.size) || !sameFile(opened, await handle.stat({ bigint: true })) ||
          !sameChain(entry, await inspect(parts, signal))) throw fileError();
      return bytes.subarray(0, total);
    } finally { await handle.close(); }
  }

  async function textFile(parts: string[], entry: Entry, signal: AbortSignal) {
    return decodeText(await fileBytes(parts, entry, signal));
  }

  async function draftFor(input: ProjectEditInput, signal: AbortSignal) {
    const checked = editInput(input);
    const parts = pathParts(checked.path, false);
    const path = parts.join("/");
    const parentParts = parts.slice(0, -1);
    const parent = await inspect(parentParts, signal);
    if (!parent.stats.isDirectory()) throw pathError();
    const destination = join(parent.path, parts.at(-1)!);
    const parents = parent.chain.map(({ dev, ino }) => ({ dev: String(dev), ino: String(ino) }));
    const snapshot: z.infer<typeof snapshotSchema> = { root: sha256(root.path), parents, target: null };
    let before = checked.before;
    let after = checked.after;
    let startLine = 1;
    let updated = after;
    let mode = 0o600;
    if (before === null) {
      const exists = await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) throw existingTarget();
    } else {
      const target = await inspect(parts, signal);
      if (target.stats.mode & 0o7000n) throw new ProjectFileError("Файл со специальными правами доступа нельзя изменить в Orbit.");
      const content = await fileBytes(parts, target, signal);
      const original = decodeText(content, true);
      const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
      const edit = replacement(original.slice(bom.length), before, after);
      ({ before, after, startLine } = edit);
      updated = bom + edit.updated;
      const { dev, ino, mtimeNs, ctimeNs } = target.stats;
      // Preserve ordinary POSIX permissions. Atomic replacement does not copy the old inode's owner or ACLs.
      mode = Number(target.stats.mode & 0o777n);
      snapshot.target = { dev: String(dev), ino: String(ino), mtime: String(mtimeNs), ctime: String(ctimeNs), mode, content: sha256(content) };
    }
    if (!sameChain(parent, await inspect(parentParts, signal))) throw staleEdit();
    const bytes = Buffer.from(updated);
    if (bytes.length > MAX_FILE_BYTES) throw sizeError();
    const patch = { version: 1 as const, path, before, after, startLine, snapshot };
    const draft: PreparedProjectEdit = Object.freeze({ ...patch, digest: editDigest(patch) });
    return { draft, parent, parentParts, destination, bytes, mode };
  }

  async function currentDraft(expected: PreparedProjectEdit, signal: AbortSignal) {
    try {
      const { path, before, after } = expected;
      const current = await draftFor({ path, before, after }, signal);
      if (current.draft.digest !== expected.digest) throw staleEdit();
      return current;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProjectFileError && error.kind === "root") throw error;
      throw staleEdit();
    }
  }

  async function children(parts: string[], directory: Entry, budget: Scan, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!directory.stats.isDirectory()) throw pathError();
    const stream = await opendir(directory.path, { bufferSize: 64 });
    const names: string[] = [];
    let count = 0;
    for await (const entry of stream) {
      signal.throwIfAborted();
      if (++count > MAX_DIRECTORY_ENTRIES || ++budget.entries > MAX_SCANNED_ENTRIES) {
        budget.truncated = true;
        return [];
      }
      const next = [...parts, entry.name];
      if (!safeName(entry.name) || (!entry.isFile() && !entry.isDirectory())) continue;
      if (next.length > MAX_DEPTH || Buffer.byteLength(next.join("/")) > MAX_PATH_BYTES) budget.truncated = true;
      else names.push(entry.name);
    }
    if (!sameChain(directory, await inspect(parts, signal))) throw fileError();
    return names.sort();
  }

  async function scanEntry<T>(signal: AbortSignal, budget: Scan, work: () => Promise<T>): Promise<T | undefined> {
    try { return await work(); }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProjectFileError && error.kind === "root") throw error;
      if (error instanceof ProjectFileError && error.kind === "size") budget.truncated = true;
    }
  }

  async function scannedText(parts: string[], entry: Entry, budget: Scan, signal: AbortSignal) {
    if (entry.stats.size > MAX_FILE_BYTES) throw sizeError();
    if (budget.bytes + Number(entry.stats.size) > MAX_SCAN_BYTES) { budget.truncated = true; return; }
    budget.bytes += Number(entry.stats.size);
    return textFile(parts, entry, signal);
  }

  return {
    async prepareEdit(input: ProjectEditInput, signal: AbortSignal) {
      return operation(signal, async () => (await draftFor(input, signal)).draft);
    },

    async applyEdit(prepared: PreparedProjectEdit, signal: AbortSignal) {
      return operation(signal, async () => {
        signal.throwIfAborted();
        const parsed = preparedEditSchema.safeParse(prepared);
        if (!parsed.success || parsed.data.digest !== editDigest(parsed.data)) throw staleEdit();
        const expected = parsed.data;
        const { parent, parentParts, destination, bytes, mode } = await currentDraft(expected, signal);
        if (!sameChain(parent, await inspect(parentParts, signal))) throw staleEdit();
        const temporary = join(parent.path, `.orbit-${randomUUID()}.tmp`);
        const staged = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        let stagedIdentity: BigIntStats | undefined;
        let moved = false;
        try {
          stagedIdentity = await staged.stat({ bigint: true });
          if (!sameChain(parent, await inspect(parentParts, signal))) throw staleEdit();
          await staged.writeFile(bytes, { signal });
          await staged.chmod(mode);
          await staged.sync();
          const written = await staged.stat({ bigint: true });
          await currentDraft(expected, signal);
          const current = await lstat(temporary, { bigint: true });
          if (written.size !== BigInt(bytes.length) || !sameFile(written, current)) throw staleEdit();
          signal.throwIfAborted();

          if (expected.before === null) {
            try { await link(temporary, destination); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw existingTarget(); throw error; }
          } else {
            // Node has no portable inode-conditional rename. Publish atomically after the last live snapshot check.
            await rename(temporary, destination);
            moved = true;
          }
          return { path: expected.path };
        } finally {
          await staged.close().catch(() => undefined);
          if (!moved && stagedIdentity) {
            try {
              const checked = await inspect(parentParts, new AbortController().signal);
              const current = await lstat(temporary, { bigint: true });
              if (sameChain(parent, checked) && current.isFile() && sameIdentity(stagedIdentity, current)) await unlink(temporary);
            } catch { /* Leave a hidden staging file if its identity or directory cannot be verified. */ }
          }
        }
      }, false);
    },

    async list(input: { path?: string }, signal: AbortSignal) {
      return operation(signal, async () => {
        const parts = pathParts(input.path, true);
        const budget = scan();
        const entries: { path: string; type: "file" | "directory" }[] = [];
        let output = 128;
        for (const name of await children(parts, await inspect(parts, signal), budget, signal)) {
          const next = [...parts, name];
          const record = await scanEntry(signal, budget, async () => {
            const entry = await inspect(next, signal);
            const type: "file" | "directory" = entry.stats.isDirectory() ? "directory" : "file";
            if (type === "file" && await scannedText(next, entry, budget, signal) === undefined) return;
            return { path: next.join("/"), type };
          });
          if (!record) continue;
          output += encodedSize(record) + 1;
          if (output > MAX_OUTPUT_BYTES || entries.length >= MAX_LISTED_ENTRIES) { budget.truncated = true; break; }
          entries.push(record);
        }
        return { entries, truncated: budget.truncated };
      });
    },

    async search(input: { query: string; path?: string }, signal: AbortSignal) {
      return operation(signal, async () => {
        const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
        if (!query || Buffer.byteLength(query) > 200 || /[\x00-\x1f\x7f]/u.test(query)) {
          throw new ProjectFileError("Для поиска укажите непустой текст до 200 байт.");
        }
        const parts = pathParts(input.path, true);
        const budget = scan();
        const matches: { path: string; line: number; text: string }[] = [];
        let output = 128;
        let full = false;

        async function visit(path: string[], entry: Entry) {
          if (entry.stats.isDirectory()) {
            for (const name of await children(path, entry, budget, signal)) {
              if (full || budget.entries > MAX_SCANNED_ENTRIES) break;
              const next = [...path, name];
              await scanEntry(signal, budget, async () => visit(next, await inspect(next, signal)));
            }
            return;
          }
          const file = await scannedText(path, entry, budget, signal);
          if (file === undefined) return;
          for (const [index, line] of linesOf(file).entries()) {
            signal.throwIfAborted();
            const hit = line.toLowerCase().indexOf(query);
            if (hit === -1) continue;
            const first = Math.max(0, hit - 40);
            const text = shorten((first ? "…" : "") + line.slice(first), 768);
            const match = { path: path.join("/"), line: index + 1, text };
            output += encodedSize(match) + 1;
            if (output > MAX_OUTPUT_BYTES || matches.length >= MAX_MATCHES) {
              full = budget.truncated = true;
              return;
            }
            matches.push(match);
          }
        }

        await visit(parts, await inspect(parts, signal));
        return { matches, truncated: budget.truncated };
      });
    },

    async read(input: { path: string; start?: number; count?: number }, signal: AbortSignal) {
      return operation(signal, async () => {
        const parts = pathParts(input.path, false);
        const start = input.start ?? 1;
        const count = input.count ?? DEFAULT_LINES;
        if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > MAX_LINES) {
          throw new ProjectFileError("Укажите положительный номер строки и объём от 1 до 200 строк.");
        }
        const path = parts.join("/");
        const lines = linesOf(await textFile(parts, await inspect(parts, signal), signal));
        if (start > Math.max(1, lines.length)) throw new ProjectFileError("В файле нет указанной строки.");
        let remaining = MAX_OUTPUT_BYTES - encodedSize(path) - 128;
        const selected: string[] = [];
        let clipped = false;
        for (const line of lines.slice(start - 1, start - 1 + count)) {
          const cost = encodedSize(line);
          if (cost > remaining) {
            if (!selected.length) { selected.push(shorten(line, remaining - 2)); clipped = true; }
            break;
          }
          selected.push(line);
          remaining -= cost;
        }
        const end = start + selected.length - 1;
        return { path, start, end, text: selected.join("\n"), truncated: clipped || end < lines.length };
      });
    },
  };
}
