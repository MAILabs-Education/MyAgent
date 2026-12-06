import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approveProjectRoot, createProjectFiles } from "../src/desktop/worker/project-files.js";

const signal = () => new AbortController().signal;

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "orbit-project-files-"));
  const root = join(directory, "workspace");
  await mkdir(root);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const approved = await approveProjectRoot(root);
  return { directory, root, approved, files: createProjectFiles(approved) };
}

test("lists, searches and reads live Unicode source using relative paths and 1-based lines", async (t) => {
  const { root, files, approved } = await fixture(t);
  assert.equal(approved.path, await realpath(root));
  assert.equal(approved.name, "workspace");
  assert.match(approved.dev, /^\d+$/);
  assert.match(approved.ino, /^\d+$/);

  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "agent.txt"), "Введение\r\nСИГНАЛ готов\r\nПоследняя строка\r\n");
  await writeFile(join(root, "README.md"), "Общий сигнал\n");
  assert.deepEqual(await files.list({}, signal()), {
    entries: [{ path: "README.md", type: "file" }, { path: "src", type: "directory" }], truncated: false,
  });
  assert.deepEqual(await files.search({ query: "сигнал", path: "src" }, signal()), {
    matches: [{ path: "src/agent.txt", line: 2, text: "СИГНАЛ готов" }], truncated: false,
  });
  assert.deepEqual(await files.read({ path: "src/agent.txt", start: 2, count: 1 }, signal()), {
    path: "src/agent.txt", start: 2, end: 2, text: "СИГНАЛ готов", truncated: true,
  });
  await writeFile(join(root, "src", "agent.txt"), "новый сигнал\n");
  assert.deepEqual(await files.read({ path: "src/agent.txt" }, signal()), {
    path: "src/agent.txt", start: 1, end: 1, text: "новый сигнал", truncated: false,
  });
  assert.equal((await files.search({ query: "новый", path: "src/agent.txt" }, signal())).matches.length, 1);
});

test("rejects unsafe root and file requests without exposing absolute filesystem paths", async (t) => {
  const { root, directory, files } = await fixture(t);
  for (const invalid of ["relative", "/", homedir()]) await assert.rejects(approveProjectRoot(invalid), /папк/i);
  const alias = join(directory, "alias");
  await symlink(root, alias, "dir");
  await assert.rejects(approveProjectRoot(alias + "/"), /папк/i);
  await writeFile(join(root, "report.txt"), "отчёт");
  for (const invalid of ["../report.txt", "a/../report.txt", "/report.txt", "C:\\report.txt", "a\0b", "a//b", "a/./b"]) {
    await assert.rejects(files.read({ path: invalid }, signal()), /пут/i);
  }
  await assert.rejects(files.read({ path: "report.txt", start: 0 }, signal()), /строк/i);
  await assert.rejects(files.search({ query: "\n" }, signal()), /поиск/i);
  await assert.rejects(files.read({ path: "missing.txt" }, signal()), (reason: Error) => !reason.message.includes(root));
});

test("filters hidden, dependency, secret and binary files and does not follow aliases", async (t) => {
  const { root, directory, files } = await fixture(t);
  const external = join(directory, "external");
  await mkdir(external);
  await writeFile(join(external, "outside.txt"), "fixture content");
  await writeFile(join(root, "visible.txt"), "fixture content");
  await writeFile(join(root, ".env"), "fixture content");
  await writeFile(join(root, "private-key.pem"), "fixture content");
  await writeFile(join(root, "credentials.json"), "fixture content");
  await writeFile(join(root, "token.json"), "fixture content");
  await writeFile(join(root, "opaque.dat"), Buffer.from([0, 170, 15, 0]));
  await mkdir(join(root, "node_modules"));
  await writeFile(join(root, "node_modules", "package.txt"), "fixture content");
  await symlink(external, join(root, "linked-directory"), "dir");
  await symlink(join(external, "outside.txt"), join(root, "linked-file.txt"), "file");
  await link(join(external, "outside.txt"), join(root, "hardlink.txt"));

  assert.deepEqual((await files.list({}, signal())).entries, [{ path: "visible.txt", type: "file" }]);
  assert.deepEqual((await files.search({ query: "fixture" }, signal())).matches.map(({ path }) => path), ["visible.txt"]);
  for (const path of [".env", "private-key.pem", "credentials.json", "token.json", "opaque.dat", "node_modules/package.txt",
    "linked-directory/outside.txt", "linked-file.txt", "hardlink.txt"]) {
    await assert.rejects(files.read({ path }, signal()));
  }
});

test("bounds oversized files, single long lines, and result counts", async (t) => {
  const { root, files } = await fixture(t);
  await writeFile(join(root, "large.txt"), "я".repeat(150_000));
  await writeFile(join(root, "line.txt"), "я".repeat(20_000));
  await writeFile(join(root, "many.txt"), "needle\n".repeat(250));

  await assert.rejects(files.read({ path: "large.txt" }, signal()), /размер|объём|больш/i);
  const line = await files.read({ path: "line.txt" }, signal());
  assert.ok(line.truncated && Buffer.byteLength(JSON.stringify(line)) <= 24 * 1024);
  assert.equal(line.end, 1);
  assert.doesNotMatch(line.text, /�/);
  const search = await files.search({ query: "needle" }, signal());
  assert.ok(search.truncated && search.matches.length > 0 && search.matches.length < 250);
  assert.ok(Buffer.byteLength(JSON.stringify(search)) <= 24 * 1024);
});

test("honors cancellation and requires new approval after a directory is replaced", async (t) => {
  const { directory, root, files } = await fixture(t);
  await writeFile(join(root, "report.txt"), "original");
  await assert.rejects(files.list({}, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(files.search({ query: "original" }, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(files.read({ path: "report.txt" }, AbortSignal.abort()), { name: "AbortError" });
  const inFlight = new AbortController();
  const running = files.search({ query: "original" }, inFlight.signal);
  inFlight.abort();
  await assert.rejects(running, { name: "AbortError" });

  await rename(root, join(directory, "previous"));
  await mkdir(root);
  await writeFile(join(root, "report.txt"), "new project");
  await assert.rejects(files.list({}, signal()), /заново/i);
  await assert.rejects(files.search({ query: "new" }, signal()), /заново/i);
  await assert.rejects(files.read({ path: "report.txt" }, signal()), /заново/i);
  const reapproved = createProjectFiles(await approveProjectRoot(root));
  assert.equal((await reapproved.read({ path: "report.txt" }, signal())).text, "new project");
});

test("prepares without writing and reloads a draft that preserves BOM, endings and mode", async (t) => {
  const { root, files, approved } = await fixture(t);
  const path = join(root, "report.txt");
  const original = "\uFEFFНачало\nстрока 1\r\nстрока 2\r\nКонец\n";
  await writeFile(path, original);
  await chmod(path, 0o640);

  const draft = await files.prepareEdit({ path: "report.txt", before: "строка 1\nстрока 2", after: "новая 1\nновая 2" }, signal());
  assert.equal(draft.path, "report.txt");
  assert.equal(draft.startLine, 2);
  assert.deepEqual(await readdir(root), ["report.txt"]);
  assert.equal(await readFile(path, "utf8"), original);
  const restored = createProjectFiles(approved);
  assert.deepEqual(await restored.applyEdit(JSON.parse(JSON.stringify(draft)), signal()), { path: "report.txt" });
  assert.equal(await readFile(path, "utf8"), "\uFEFFНачало\nновая 1\r\nновая 2\r\nКонец\n");
  assert.equal((await lstat(path)).mode & 0o777, 0o640);
  assert.deepEqual(await readdir(root), ["report.txt"]);
});

test("rejects stale targets, replaced ancestors and changed serialized drafts", async (t) => {
  const { root, files } = await fixture(t);
  const folder = join(root, "src");
  const path = join(folder, "a.txt");
  const input = { path: "src/a.txt", before: "old", after: "update" };
  await mkdir(folder);
  await writeFile(path, "old");

  const tamper = await files.prepareEdit(input, signal());
  await assert.rejects(files.applyEdit({ ...tamper, after: "changed draft" }, signal()), /черновик/i);
  await assert.rejects(files.applyEdit({ ...tamper, startLine: 3 }, signal()), /черновик/i);
  await writeFile(path, "old plus new content");
  await assert.rejects(files.applyEdit(tamper, signal()), /черновик|изменил/i);
  assert.equal(await readFile(path, "utf8"), "old plus new content");

  await writeFile(path, "old");
  const replaced = await files.prepareEdit(input, signal());
  const replacement = join(folder, "replacement");
  await writeFile(replacement, "old");
  await rename(replacement, path);
  await assert.rejects(files.applyEdit(replaced, signal()), /черновик|изменил/i);

  const moved = await files.prepareEdit(input, signal());
  await rename(folder, join(root, "other"));
  await mkdir(folder);
  await rename(join(root, "other", "a.txt"), path);
  await assert.rejects(files.applyEdit(moved, signal()), /черновик|изменил/i);
  assert.equal(await readFile(path, "utf8"), "old");
});

test("creates non-executable files without overwriting an existing or concurrently created target", async (t) => {
  const { root, files } = await fixture(t);
  const target = "new.txt";
  const first = await files.prepareEdit({ path: target, before: null, after: "first\n" }, signal());
  const second = await files.prepareEdit({ path: target, before: null, after: "second\n" }, signal());
  await assert.rejects(lstat(join(root, target)), { code: "ENOENT" });
  const results = await Promise.allSettled([files.applyEdit(first, signal()), files.applyEdit(second, signal())]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.match(await readFile(join(root, target), "utf8"), /^(?:first|second)\n$/);
  assert.equal((await lstat(join(root, target))).mode & 0o111, 0);
  assert.equal((await lstat(join(root, target))).nlink, 1);
  await assert.rejects(files.prepareEdit({ path: target, before: null, after: "overwrite" }, signal()), /существует/i);
  await assert.rejects(files.prepareEdit({ path: "missing/new.txt", before: null, after: "data" }, signal()));
  assert.deepEqual(await readdir(root), [target]);
});

test("protects links, fragment uniqueness and patch limits", async (t) => {
  const { directory, root, files } = await fixture(t);
  const outside = join(directory, "external.txt");
  await writeFile(outside, "fixture");
  await symlink(outside, join(root, "alias.txt"), "file");
  await link(outside, join(root, "hardlink.txt"));
  for (const path of ["alias.txt", "hardlink.txt"]) {
    await assert.rejects(files.prepareEdit({ path, before: "fixture", after: "edited" }, signal()));
    await assert.rejects(files.prepareEdit({ path, before: null, after: "edited" }, signal()));
  }
  assert.equal(await readFile(outside, "utf8"), "fixture");

  await writeFile(join(root, "source.txt"), "one\none\nunique\n");
  await assert.rejects(files.prepareEdit({ path: "source.txt", before: "one", after: "two" }, signal()), /ровно один/i);
  await assert.rejects(files.prepareEdit({ path: "source.txt", before: "unique", after: "unique" }, signal()), /совпад|изменен/i);
  await assert.rejects(files.prepareEdit({ path: "source.txt", before: "unique", after: "x".repeat(12_001) }, signal()), /12/);
  await assert.rejects(files.prepareEdit({ path: "source.txt", before: "unique", after: "bad\0text" }, signal()));
  await chmod(join(root, "source.txt"), 0o4640);
  await assert.rejects(files.prepareEdit({ path: "source.txt", before: "unique", after: "new" }, signal()), /прав/i);
  await chmod(join(root, "source.txt"), 0o640);

  await writeFile(join(root, "limited.txt"), "q".repeat(260_000) + "unique");
  await assert.rejects(files.prepareEdit({ path: "limited.txt", before: "unique", after: "ж".repeat(5000) }, signal()), /размер/i);
  const draft = await files.prepareEdit({ path: "source.txt", before: "unique", after: "new" }, signal());
  await assert.rejects(files.applyEdit(draft, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(await readFile(join(root, "source.txt"), "utf8"), "one\none\nunique\n");
  assert.ok((await readdir(root)).every(path => !path.startsWith(".orbit-")));
});

test("protects macOS packages found inside a project or selected as project folders", async (t) => {
  const { root, files } = await fixture(t);
  for (const name of ["Orbit.app", "Agent.Framework", "Resources.bundle"]) {
    const subdirectory = join(root, name, "Contents");
    await mkdir(subdirectory, { recursive: true });
    await writeFile(join(subdirectory, "startup.js"), "original\n");
    await assert.rejects(approveProjectRoot(subdirectory), /папк/i);
    const savedPath = await realpath(subdirectory);
    const { dev, ino } = await lstat(savedPath, { bigint: true });
    const restored = createProjectFiles({ path: savedPath, name: "Contents", dev: String(dev), ino: String(ino) });
    await assert.rejects(restored.read({ path: "startup.js" }, signal()), /заново/i);
    await assert.rejects(files.list({ path: `${name}/Contents` }, signal()), /пут/i);
    await assert.rejects(files.prepareEdit({ path: `${name}/Contents/startup.js`, before: "original", after: "changed" }, signal()), /пут/i);
  }
  assert.deepEqual((await files.list({}, signal())).entries, []);
  assert.deepEqual((await files.search({ query: "original" }, signal())).matches, []);
});
