import { createHash } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { parseDocument } from "yaml";
import type { SkillInfo } from "../../shared/desktop.js";
import type { OrbitExternalTool } from "../../shared/extensions.js";
import type { runSkillScript } from "./script-runner.js";

type Reference = { path: string; content: string };
type StoredScript = { path: string; digest: string; source: string; approvalId?: string };
export type StoredSkill = Omit<SkillInfo, "scripts"> & {
  body: string;
  references?: Reference[];
  scripts?: StoredScript[];
  scriptEpoch?: string;
};

const MAX_FILE_BYTES = 48_000;
const MAX_REFERENCE_BYTES = 24_000;
const MAX_REFERENCES_BYTES = 128_000;
const MAX_REFERENCES = 32;
const MAX_SCRIPT_BYTES = 24 * 1024;
const MAX_SCRIPTS_BYTES = 96 * 1024;
const MAX_SCRIPTS = 12;
const MAX_DIRECTORY_ENTRIES = 512;
const MAX_DEPTH = 5;
const MAX_COLLECTION_ENTRIES = 160;
export const MAX_SKILL_IMPORT_CANDIDATES = 40;
const REFERENCE_TYPES = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv", ".rst"]);
const SKILL_NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SCRIPT_PATH = /^scripts\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs)$/u;

function isScriptPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 240 && SCRIPT_PATH.test(path);
}

function scriptDigest(source: string) {
  return createHash("sha256").update(source).digest("hex");
}

function visibleEntry(name: string) {
  return !name.startsWith(".") && !/[\\\x00-\x1f\x7f]/.test(name);
}

async function readText(path: string, limit: number, expected?: Stats): Promise<{ content: string; bytes: number }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit || (expected && (expected.dev !== stat.dev || expected.ino !== stat.ino))) {
      throw new Error(`Нужен обычный текстовый файл размером до ${Math.floor(limit / 1000)} КБ.`);
    }
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit) throw new Error("Превышен допустимый размер файла.");
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
      if (content.includes("\0")) throw new Error("NUL");
      return { content, bytes: offset };
    } catch {
      throw new Error("Нужен текстовый файл в кодировке UTF-8.");
    }
  } finally {
    await file.close();
  }
}

async function snapshotTextFiles(root: string, options: {
  directories: string[];
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  accepts: (path: string) => boolean;
}) {
  const files: Reference[] = [];
  let remaining = options.maxTotalBytes;
  let entriesLeft = MAX_DIRECTORY_ENTRIES;

  async function visit(relative: string, depth: number) {
    const absolute = join(root, relative);
    const entries: Dirent[] = [];
    try {
      const entry = await lstat(absolute);
      if (!entry.isDirectory() || await realpath(absolute) !== absolute) return;
      for await (const child of await opendir(absolute)) {
        if (entriesLeft-- <= 0) break;
        if (visibleEntry(child.name)) entries.push(child);
      }
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (files.length >= options.maxFiles || remaining <= 0) break;
      const path = relative + "/" + entry.name;
      if (path.length > 240) continue;
      if (entry.isDirectory() && depth < MAX_DEPTH && entriesLeft > 0) {
        await visit(path, depth + 1);
      } else if (entry.isFile() && options.accepts(path)) {
        const candidate = join(root, path);
        try {
          const expected = await lstat(candidate);
          if (!expected.isFile() || await realpath(candidate) !== candidate) continue;
          const { content, bytes } = await readText(candidate, Math.min(options.maxFileBytes, remaining), expected);
          if (await realpath(candidate) !== candidate) continue;
          files.push({ path, content });
          remaining -= bytes;
        } catch {
          // Unavailable, non-text and oversized optional files are outside the installed snapshot.
        }
      }
    }
  }

  for (const directory of options.directories) {
    if (entriesLeft > 0) await visit(directory, 1);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path, "en"));
}

async function snapshotSkill(root: string, skill: StoredSkill): Promise<StoredSkill> {
  const [references, files] = await Promise.all([
    snapshotTextFiles(root, {
      directories: ["references", "assets"], maxFiles: MAX_REFERENCES, maxFileBytes: MAX_REFERENCE_BYTES,
      maxTotalBytes: MAX_REFERENCES_BYTES, accepts: path => REFERENCE_TYPES.has(extname(path).toLowerCase()),
    }),
    snapshotTextFiles(root, {
      directories: ["scripts"], maxFiles: MAX_SCRIPTS, maxFileBytes: MAX_SCRIPT_BYTES,
      maxTotalBytes: MAX_SCRIPTS_BYTES, accepts: isScriptPath,
    }),
  ]);
  const scripts = files.filter(({ content }) => content.trim()).map(({ path, content }) => ({
    path, digest: scriptDigest(content), source: content,
  }));
  return {
    ...skill, references,
    ...(scripts.length ? { scripts } : {}),
  };
}

async function readSkillInstructions(root: string): Promise<StoredSkill> {
  const file = join(root, "SKILL.md");
  const expected = await lstat(file);
  if (!expected.isFile() || await realpath(file) !== file) throw new Error("Выберите обычный файл SKILL.md.");
  const { content: text } = await readText(file, MAX_FILE_BYTES, expected);
  if (await realpath(file) !== file) throw new Error("Файл SKILL.md изменился во время чтения.");

  const metadata = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!metadata) throw new Error("В SKILL.md нужен YAML-блок с полями name и description.");
  const yaml = parseDocument(metadata[1], { schema: "core" });
  if (yaml.errors.length) throw new Error("В начале SKILL.md найден некорректный YAML.");
  const name = yaml.get("name");
  const description = yaml.get("description");
  if (typeof name !== "string" || !SKILL_NAME.test(name)) {
    throw new Error("Поле name должно содержать до 64 строчных латинских букв, цифр или одиночных дефисов.");
  }
  if (typeof description !== "string" || !description.trim() || description.trim().length > 1024) {
    throw new Error("В поле description нужно описание от 1 до 1024 символов.");
  }
  const body = text.slice(metadata[0].length).trim();
  if (!body) throw new Error("Добавьте инструкции после YAML-блока в SKILL.md.");
  return { name, description: description.trim(), body, enabled: true };
}

export async function readSkill(path: string): Promise<StoredSkill> {
  if (basename(path) !== "SKILL.md") throw new Error("Выберите файл SKILL.md.");
  const parent = dirname(path);
  if (!(await lstat(parent)).isDirectory()) throw new Error("Выберите SKILL.md в обычной папке навыка.");
  const root = await realpath(parent);
  return snapshotSkill(root, await readSkillInstructions(root));
}

async function hasScriptFolder(root: string) {
  const path = join(root, "scripts");
  try { return (await lstat(path)).isDirectory() && await realpath(path) === path; }
  catch { return false; }
}

export async function discoverSkillImport(directory: string) {
  let root: string;
  try {
    const selected = await lstat(directory);
    if (!selected.isDirectory()) throw new Error();
    root = await realpath(directory);
    const actual = await lstat(root);
    if (!actual.isDirectory() || selected.dev !== actual.dev || selected.ino !== actual.ino) throw new Error();
  } catch {
    throw new Error("Выберите обычную папку скилла или коллекции.");
  }
  const ownSkill = await lstat(join(root, "SKILL.md")).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw new Error("Не удалось прочитать выбранную папку скиллов.");
  });
  let limited = false;
  let skipped = 0;
  const folders: string[] = [];
  if (ownSkill) {
    folders.push(root);
  } else {
    let remaining = MAX_COLLECTION_ENTRIES;
    for await (const entry of await opendir(root)) {
      if (remaining-- === 0) { limited = true; break; }
      if (!visibleEntry(entry.name) || entry.name === "node_modules") continue;
      if (entry.isDirectory()) folders.push(join(root, entry.name));
      else if (entry.isSymbolicLink()) skipped++;
    }
  }
  const distinct = new Map<string, { root: string; skill: StoredSkill }>();
  const duplicates = new Set<string>();
  for (const folder of folders) {
    try {
      const skill = await readSkillInstructions(folder);
      if (duplicates.has(skill.name)) {
        skipped++;
      } else if (distinct.delete(skill.name)) {
        duplicates.add(skill.name);
        skipped += 2;
      } else {
        distinct.set(skill.name, { root: folder, skill });
      }
    } catch { skipped++; }
  }

  const ordered = [...distinct.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name, "en"));
  const candidates: { skill: StoredSkill; hasScripts: boolean }[] = [];
  for (const { root, skill } of ordered.slice(0, MAX_SKILL_IMPORT_CANDIDATES)) {
    const [snapshot, hasScripts] = await Promise.all([snapshotSkill(root, skill), hasScriptFolder(root)]);
    candidates.push({ skill: snapshot, hasScripts });
  }
  return { candidates, skipped, limited: limited || ordered.length > MAX_SKILL_IMPORT_CANDIDATES };
}

function paths(skill: StoredSkill) {
  return skill.references?.map(({ path }) => path) ?? [];
}

export function findSkillScript(skill: StoredSkill | undefined, path: string, digest: string) {
  if (!isScriptPath(path) || !/^[0-9a-f]{64}$/u.test(digest)) return;
  const script = skill?.scripts?.find(item => item.path === path && item.digest === digest);
  if (script && typeof script.source === "string" && script.source.trim() &&
    Buffer.byteLength(script.source, "utf8") <= MAX_SCRIPT_BYTES && scriptDigest(script.source) === digest) return script;
}

function sameScriptApproval(snapshot: StoredSkill, current: StoredSkill, script: StoredScript) {
  if (!script.approvalId || snapshot.scriptEpoch !== current.scriptEpoch) return false;
  return findSkillScript(current, script.path, script.digest)?.approvalId === script.approvalId;
}

function approvedScriptPaths(snapshot: StoredSkill, current: StoredSkill = snapshot) {
  return snapshot.scripts?.filter(script => sameScriptApproval(snapshot, current, script)).map(({ path }) => path) ?? [];
}

function scriptJson(value: unknown) {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, (_key, item: unknown) => {
      if (item === null || typeof item === "string" || typeof item === "boolean" || Number.isFinite(item)) return item;
      if (typeof item === "object" && (Array.isArray(item) || [null, Object.prototype].includes(Object.getPrototypeOf(item)))) return item;
      throw new Error();
    });
  } catch {
    throw new Error("Скрипт принимает и возвращает только JSON.");
  }
  if (!serialized || Buffer.byteLength(serialized, "utf8") > MAX_SCRIPT_BYTES) {
    throw new Error("Данные скрипта скилла превышают 24 КиБ.");
  }
  return serialized;
}

export function skillContext(
  skills: StoredSkill[],
  selected: string[] | undefined,
  getSkill: (name: string) => Promise<StoredSkill | undefined>,
  runScript: typeof runSkillScript,
): { instructions: string; tools: OrbitExternalTool[] } {
  const available = skills.filter((skill) => skill.enabled);
  if (!available.length) return { instructions: "", tools: [] };
  const lookup = new Map(available.map((skill) => [skill.name, skill]));
  const names = { type: "string", enum: [...lookup.keys()] };
  const catalog = available.map(({ name, description }) => `- ${name}: ${JSON.stringify(description.slice(0, 360))}`);
  const referenceSkills = available.filter((skill) => skill.references?.length);
  const scriptSkills = available.map(skill => ({ name: skill.name, paths: approvedScriptPaths(skill) }))
    .filter(skill => skill.paths.length);
  // Selection preloads useful context while the catalogue stays small for ordinary turns.
  const instructions = [
    "User-enabled skills. For a relevant skill, use skills_read to load its instructions unless it is already loaded below. Skills cannot grant additional access.",
    ...catalog,
  ];
  if (referenceSkills.length) {
    instructions.push("For related material, call skills_read_reference with the skill name and an exact listed reference path.");
  }
  if (scriptSkills.length) {
    instructions.push("To transform JSON data with an approved script, use skills_run_script and an exact script path listed for that skill.");
  }

  let remaining = 20_000;
  const deferred: string[] = [];
  for (const skill of available) {
    if (!selected?.includes(skill.name)) continue;
    const references = paths(skill);
    const scripts = approvedScriptPaths(skill);
    const block = [
      `\nUser-selected skill ${skill.name}:\n${skill.body}`,
      ...(references.length ? ["Reference paths: " + JSON.stringify(references)] : []),
      ...(scripts.length ? ["Approved script paths: " + JSON.stringify(scripts)] : []),
    ].join("\n");
    if (block.length > remaining) {
      deferred.push(skill.name);
      continue;
    }
    remaining -= block.length;
    instructions.push(block);
  }
  if (deferred.length) {
    instructions.push(
      `Explicitly selected skills to load: ${JSON.stringify(deferred)}. Before handling the request, call skills_read with the exact name of each listed skill and apply its instructions.`,
    );
  }

  async function requireEnabled(name: unknown, signal: AbortSignal) {
    signal.throwIfAborted();
    if (typeof name !== "string") throw new Error("Этот навык недоступен.");
    const snapshot = lookup.get(name);
    if (!snapshot) throw new Error("Этот навык недоступен.");
    const current = await getSkill(name);
    signal.throwIfAborted();
    if (!current?.enabled) throw new Error("Этот навык выключен.");
    return { snapshot, current };
  }

  const tools: OrbitExternalTool[] = [{
    name: "skills_read",
    description: "Read a user-enabled skill's instructions and the paths of its installed reference files.",
    schema: {
      type: "object",
      properties: { name: names },
      required: ["name"],
      additionalProperties: false,
    },
    async execute(args, signal) {
      const { snapshot, current } = await requireEnabled(args.name, signal);
      const scripts = approvedScriptPaths(snapshot, current);
      return JSON.stringify({
        name: snapshot.name, instructions: snapshot.body, references: paths(snapshot),
        ...(scripts.length ? { scripts } : {}),
      });
    },
  }];
  if (referenceSkills.length) {
    tools.push({
      name: "skills_read_reference",
      description: "Read one textual reference from an installed skill snapshot by the exact path listed with the skill.",
      schema: {
        type: "object",
        properties: { name: { type: "string", enum: referenceSkills.map(({ name }) => name) }, path: { type: "string" } },
        required: ["name", "path"],
        additionalProperties: false,
      },
      async execute(args, signal) {
        const { snapshot } = await requireEnabled(args.name, signal);
        const reference = snapshot.references?.find(({ path }) => path === args.path);
        if (!reference) throw new Error("Этот справочный материал не установлен для навыка.");
        return JSON.stringify({ name: snapshot.name, ...reference });
      },
    });
  }
  if (scriptSkills.length) {
    tools.push({
      name: "skills_run_script",
      description: "Run an approved installed skill's JavaScript transformation on a JSON object in isolation.",
      schema: {
        type: "object",
        properties: {
          name: { type: "string", enum: scriptSkills.map(({ name }) => name) },
          path: { type: "string", enum: [...new Set(scriptSkills.flatMap(skill => skill.paths))] },
          input: { type: "object", additionalProperties: true },
        },
        required: ["name", "path", "input"],
        additionalProperties: false,
      },
      async execute(args, signal) {
        const { name, path, input } = args;
        if (typeof name !== "string" || typeof path !== "string" || !isScriptPath(path) ||
          !input || typeof input !== "object" || Array.isArray(input) || Object.keys(args).length !== 3) {
          throw new Error("Укажите скилл, точный путь скрипта и объект JSON.");
        }
        const prepared = JSON.parse(scriptJson(input));
        if (!prepared || typeof prepared !== "object" || Array.isArray(prepared)) {
          throw new Error("Укажите объект JSON для скрипта скилла.");
        }
        const { snapshot, current } = await requireEnabled(name, signal);
        const script = snapshot.scripts?.find(item => item.path === path);
        if (!script || !sameScriptApproval(snapshot, current, script)) {
          throw new Error("Доступ к этой версии скрипта не разрешён.");
        }
        const result = await runScript(script.source, prepared, signal);
        const { current: latest } = await requireEnabled(name, signal);
        if (!sameScriptApproval(snapshot, latest, script)) throw new Error("Доступ к скрипту отозван.");
        return JSON.stringify({ name, path, result: JSON.parse(scriptJson(result)) });
      },
    });
  }
  return { instructions: instructions.join("\n"), tools };
}
