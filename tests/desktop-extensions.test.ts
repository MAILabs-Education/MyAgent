import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createExtensions } from "../src/desktop/extensions/index.js";
import { createSkillScriptRunner } from "../src/desktop/extensions/script-runner.js";
import { skillContext, type StoredSkill } from "../src/desktop/extensions/skills.js";
import type { McpConfig, McpCredential } from "../src/shared/desktop.js";

async function profile(
  t: TestContext,
  openCredential?: (config: McpConfig, sealed: string) => Promise<McpCredential>,
  runScript?: (source: string, input: unknown, signal: AbortSignal) => Promise<unknown>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orbit-extensions-"));
  const extensions = createExtensions(dir, openCredential, runScript);
  t.after(async () => { await extensions.close(); await rm(dir, { force: true, recursive: true }); });
  return { dir, extensions };
}

test("keeps explicitly selected skills visible when their instructions exceed the inline budget", async () => {
  const skills: StoredSkill[] = [
    { name: "large-skill", description: "Large skill", enabled: true, body: "Large instructions. ".repeat(1200) },
    { name: "inline-skill", description: "Inline skill", enabled: true, body: "Inline instructions. ".repeat(600) },
    { name: "next-skill", description: "Next skill", enabled: true, body: "Other instructions. ".repeat(600) },
    { name: "catalog-only", description: "Catalog skill", enabled: true, body: "Unselected instructions." },
  ];
  const getSkill = async (name: string) => skills.find(skill => skill.name === name);
  const noScript = async () => undefined;
  const ordinary = skillContext(skills, undefined, getSkill, noScript);
  const selected = skillContext(skills, ["large-skill", "inline-skill", "next-skill", "large-skill"], getSkill, noScript);

  assert.doesNotMatch(ordinary.instructions, /Explicitly selected skills/);
  assert.match(selected.instructions, /User-selected skill inline-skill/);
  const deferred = selected.instructions.split("\n").find(line => line.startsWith("Explicitly selected skills"));
  assert.ok(deferred);
  assert.match(deferred, /\["large-skill","next-skill"\]/);
  assert.match(deferred, /call skills_read .*each listed skill/i);
  assert.doesNotMatch(deferred, /catalog-only|inline-skill/);
  assert.doesNotMatch(selected.instructions, /Large instructions\.|Other instructions\.|Unselected instructions\./);

  const read = selected.tools.find(tool => tool.name === "skills_read");
  assert.ok(read);
  for (const name of ["large-skill", "next-skill"]) {
    const result = await read.execute({ name }, new AbortController().signal);
    assert.equal(JSON.parse(result).instructions, (await getSkill(name))?.body);
  }
});

test("validates skill imports, supports selected and on-demand skills, and keeps skill preferences", async (t) => {
  const { dir, extensions } = await profile(t);
  const invalid = join(dir, "bad.txt");
  await writeFile(invalid, "anything");
  await assert.rejects(extensions.importSkill(invalid), /SKILL\.md/i);
  const folder = join(dir, "summarize-receipts");
  await mkdir(folder);
  const skill = join(folder, "SKILL.md");
  await writeFile(skill, "---\nname: bad--name\ndescription: rejected\n---\n# Invalid\n");
  await assert.rejects(extensions.importSkill(skill), /name/i);
  await writeFile(skill, "---\nname: summarize-receipts\ndescription: >\n  Summarize receipts\n  and identify totals.\n---\n# Steps\nKeep the audited total.\n");
  const imported = await extensions.importSkill(skill);
  assert.deepEqual(imported.skills, [{ name: "summarize-receipts", description: "Summarize receipts and identify totals.", enabled: true }]);

  const context = await extensions.agentContext(["summarize-receipts"]);
  assert.match(context.instructions, /Keep the audited total/);
  const onDemand = await extensions.agentContext();
  assert.match(onDemand.instructions, /Summarize receipts and identify totals/);
  assert.doesNotMatch(onDemand.instructions, /Keep the audited total/);
  const read = onDemand.tools.find((tool) => tool.name === "skills_read");
  assert.ok(read);
  assert.match(await read.execute({ name: "summarize-receipts" }, AbortSignal.timeout(1000)), /Keep the audited total/);
  await assert.rejects(read.execute({ name: "../secrets" }, AbortSignal.timeout(1000)));

  await extensions.setSkill("summarize-receipts", false);
  await assert.rejects(read.execute({ name: "summarize-receipts" }, AbortSignal.timeout(1000)));
  await extensions.close();
  const reopened = createExtensions(dir);
  try {
    assert.equal((await reopened.list()).skills[0].enabled, false);
    assert.deepEqual((await reopened.agentContext(["summarize-receipts"])).tools, []);
    assert.deepEqual((await reopened.deleteSkill("summarize-receipts")).skills, []);
  } finally { await reopened.close(); }
});


test("snapshots only visible text references inside an installed skill", async (t) => {
  const { dir, extensions } = await profile(t);
  const skillDir = join(dir, "checked-references");
  const skill = join(skillDir, "SKILL.md");
  const guide = join(skillDir, "references", "nested", "guide.md");
  const outside = join(dir, "outside.txt");
  await mkdir(join(skillDir, "references", "nested"), { recursive: true });
  await mkdir(join(skillDir, "references", ".hidden"));
  await mkdir(join(skillDir, "assets"));
  await mkdir(join(skillDir, "scripts"));
  await writeFile(skill, "---\nname: checked-references\ndescription: Check the connected references.\n---\nRead the guide.\n");
  await writeFile(guide, "Original reference");
  await writeFile(outside, "Outside content");
  await writeFile(join(skillDir, "references", ".hidden", "private.md"), "Hidden content");
  await writeFile(join(skillDir, "references", ".private.md"), "Hidden file");
  await writeFile(join(skillDir, "references", "oversized.md"), "a".repeat(90_000));
  await writeFile(join(skillDir, "assets", "template.json"), '{"name":"template"}');
  await writeFile(join(skillDir, "assets", "diagram.png"), Buffer.from([255, 0, 0]));
  await writeFile(join(skillDir, "scripts", "script.txt"), "A script note");
  await symlink(outside, join(skillDir, "references", "external.md"));
  await symlink(dir, join(skillDir, "references", "external-folder"));

  await extensions.importSkill(skill);
  const { instructions, tools } = await extensions.agentContext(["checked-references"]);
  assert.match(instructions, /references\/nested\/guide.md/);
  assert.doesNotMatch(instructions, /external|hidden|oversized/);
  const read = tools.find(({ name }) => name === "skills_read");
  const reference = tools.find(({ name }) => name === "skills_read_reference");
  assert.ok(read && reference);
  const signal = AbortSignal.timeout(1000);
  assert.deepEqual(JSON.parse(await read.execute({ name: "checked-references" }, signal)).references,
    ["assets/template.json", "references/nested/guide.md"]);
  const input = { name: "checked-references", path: "references/nested/guide.md" };

  await writeFile(guide, "Changed on disk");
  await rm(join(skillDir, "assets", "template.json"));
  assert.deepEqual(JSON.parse(await reference.execute(input, signal)),
    { name: "checked-references", path: input.path, content: "Original reference" });
  for (const unsafe of ["../outside.txt", "references/../SKILL.md", "references/.private.md", "references/external.md",
    "references/external-folder/outside.txt", "references/oversized.md", "scripts/script.txt", outside]) {
    await assert.rejects(reference.execute({ ...input, path: unsafe }, signal), /материал/i);
  }

  await extensions.close();
  const reopened = createExtensions(dir);
  try {
    const restored = (await reopened.agentContext()).tools.find(({ name }) => name === "skills_read_reference");
    assert.ok(restored);
    assert.match(await restored.execute(input, signal), /Original reference/);
    await reopened.importSkill(skill);
    const updated = (await reopened.agentContext()).tools.find(({ name }) => name === "skills_read_reference");
    assert.ok(updated);
    assert.match(await updated.execute(input, signal), /Changed on disk/);
    assert.match(await restored.execute(input, signal), /Original reference/);
    await reopened.setSkill("checked-references", false);
    await assert.rejects(restored.execute(input, signal), /выключен/i);
  } finally { await reopened.close(); }
});

test("keeps loading skills saved before reference snapshots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orbit-legacy-skill-"));
  await writeFile(join(dir, "extensions.json"), JSON.stringify({
    skills: [{ name: "legacy", description: "An existing skill", enabled: true, body: "Existing instructions." }],
    servers: [],
  }));
  const extensions = createExtensions(dir);
  t.after(async () => { await extensions.close(); await rm(dir, { force: true, recursive: true }); });
  const { instructions, tools } = await extensions.agentContext(["legacy"]);
  assert.match(instructions, /Existing instructions/);
  assert.deepEqual(tools.map(({ name }) => name), ["skills_read"]);
  assert.deepEqual(JSON.parse(await tools[0].execute({ name: "legacy" }, AbortSignal.timeout(1000))).references, []);
});

async function writeSkillFolder(root: string, directory: string, name: string, body: string) {
  const folder = join(root, directory);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), `---\nname: ${name}\ndescription: Instructions for ${name}.\n---\n${body}\n`);
  return folder;
}

test("previews safe skill folders and applies a selected snapshot without changing permissions", async (t) => {
  const { dir, extensions } = await profile(t);
  const collection = join(dir, "collection");
  const alpha = await writeSkillFolder(collection, "alpha-source", "alpha", "Previously installed.");
  await extensions.importSkill(join(alpha, "SKILL.md"));
  await extensions.setSkill("alpha", false);
  await writeSkillFolder(collection, "alpha-source", "alpha", "Snapshot to install.");
  const beta = await writeSkillFolder(collection, "beta-source", "beta", "Instructions for Beta.");
  await writeFile(join(beta, "SKILL.md"), "---\nname: beta\ndescription: Instructions for beta.\nallowed-tools: Shell mcp_echo\n---\nInstructions for Beta.");
  await mkdir(join(beta, "scripts"));
  await writeFile(join(beta, "scripts", "format.js"), "export default () => { throw new Error('must not execute'); };");
  await mkdir(join(alpha, "references"));
  await writeFile(join(alpha, "references", "guide.md"), "A useful detail.");
  await writeFile(join(alpha, "references", "binary.md"), Buffer.from([255, 0, 0]));
  await symlink(beta, join(alpha, "scripts"));
  await writeSkillFolder(collection, "duplicate-a", "duplicate", "First duplicate.");
  await writeSkillFolder(collection, "duplicate-b", "duplicate", "Second duplicate.");
  await mkdir(join(collection, "invalid"));
  await writeFile(join(collection, "invalid", "SKILL.md"), "---\nname: []\n---\nBad frontmatter.");
  await mkdir(join(collection, "binary"));
  await writeFile(join(collection, "binary", "SKILL.md"), Buffer.from([255, 0, 0]));
  const outside = await writeSkillFolder(dir, "outside", "outside", "Outside the selected root.");
  await symlink(outside, join(collection, "linked-directory"));
  await mkdir(join(collection, "linked-file"));
  await symlink(join(outside, "SKILL.md"), join(collection, "linked-file", "SKILL.md"));
  await writeSkillFolder(join(collection, "nested"), "child-skill", "too-deep", "Not a direct child.");
  await writeFile(join(collection, "README.md"), "# Collection");

  const preview = await extensions.previewSkillImport(collection);
  assert.deepEqual(preview.candidates, [
    { name: "alpha", description: "Instructions for alpha.", installed: true, references: 1, hasScripts: false },
    { name: "beta", description: "Instructions for beta.", installed: false, references: 0, hasScripts: true, runnableScripts: 1 },
  ]);
  assert.equal(preview.skipped, 7);
  assert.equal(preview.limited, false);
  assert.deepEqual((await extensions.list()).skills.map(({ name, enabled }) => [name, enabled]), [["alpha", false]]);
  await assert.rejects(extensions.applySkillImport(preview.id, ["alpha", "duplicate"]), /предпросмотр/i);
  await assert.rejects(extensions.applySkillImport(preview.id, ["alpha", "alpha"]), /предпросмотр/i);
  assert.equal((await extensions.list()).skills.length, 1);
  await writeSkillFolder(collection, "alpha-source", "alpha", "Changed after preview.");
  await writeFile(join(alpha, "references", "guide.md"), "Changed after preview.");
  const applied = await extensions.applySkillImport(preview.id, ["alpha"]);
  assert.deepEqual(applied.skills.map(({ name, enabled }) => [name, enabled]), [["alpha", false]]);
  await assert.rejects(extensions.applySkillImport(preview.id, ["alpha"]), /предпросмотр/i);
  await extensions.setSkill("alpha", true);
  const { instructions, tools } = await extensions.agentContext(["alpha"]);
  assert.match(instructions, /Snapshot to install/);
  assert.doesNotMatch(instructions, /Changed after preview/);
  const read = tools.find(tool => tool.name === "skills_read_reference");
  assert.ok(read);
  const excerpt = await read.execute({ name: "alpha", path: "references/guide.md" }, AbortSignal.timeout(1000));
  assert.match(excerpt, /A useful detail/);

  const one = await extensions.previewSkillImport(beta);
  assert.deepEqual(one.candidates.map(item => item.name), ["beta"]);
  const imported = await extensions.applySkillImport(one.id, ["beta"]);
  assert.equal(imported.skills.find(skill => skill.name === "beta")?.enabled, true);
  const betaContext = await extensions.agentContext(["beta"]);
  assert.match(betaContext.instructions, /Instructions for Beta/);
  assert.doesNotMatch(betaContext.instructions, /Shell|mcp_echo/);
  assert.deepEqual(betaContext.tools.map(tool => tool.name), ["skills_read", "skills_read_reference"]);
  await assert.rejects(extensions.previewSkillImport(join(collection, "linked-directory")), /папк/i);
});

test("keeps only a current, owner-scoped skill preview and never applies it twice", async (t) => {
  const { dir, extensions } = await profile(t);
  const other = (await profile(t)).extensions;
  const folder = await writeSkillFolder(dir, "workflow", "workflow", "Selected steps.");
  const old = await extensions.previewSkillImport(folder);
  const current = await extensions.previewSkillImport(folder);
  await assert.rejects(extensions.applySkillImport(old.id, ["workflow"]), /предпросмотр/i);
  await assert.rejects(other.applySkillImport(current.id, ["workflow"]), /предпросмотр/i);
  const results = await Promise.allSettled([
    extensions.applySkillImport(current.id, ["workflow"]),
    extensions.applySkillImport(current.id, ["workflow"]),
  ]);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
  assert.equal((await other.list()).skills.length, 0);

  const changed = await extensions.previewSkillImport(folder);
  await writeSkillFolder(dir, "workflow", "workflow", "A different installation.");
  await extensions.importSkill(join(folder, "SKILL.md"));
  await assert.rejects(extensions.applySkillImport(changed.id, ["workflow"]), /предпросмотр/i);

  const expiring = await extensions.previewSkillImport(folder);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"] });
  t.mock.timers.setTime(now + 11 * 60_000);
  await assert.rejects(extensions.applySkillImport(expiring.id, ["workflow"]), /предпросмотр/i);
});

test("caps the number of skill snapshots staged for a collection", async (t) => {
  const { dir, extensions } = await profile(t);
  for (let index = 0; index < 41; index++) {
    const name = "preset-" + String(index).padStart(2, "0");
    await writeSkillFolder(dir, name, name, "A reusable skill.");
  }
  const preview = await extensions.previewSkillImport(dir);
  assert.equal(preview.candidates.length, 40);
  assert.equal(preview.limited, true);
  assert.equal((await extensions.list()).skills.length, 0);
  await assert.rejects(readFile(join(dir, "extensions.json")), { code: "ENOENT" });
});

test("installs script snapshots, exposes only approved paths and invalidates approvals when code or paths change", async (t) => {
  const worker = new URL("../src/desktop/extensions/skill-script-worker.ts", import.meta.url);
  const { dir, extensions } = await profile(t, undefined, createSkillScriptRunner(worker));
  const folder = await writeSkillFolder(dir, "table-skill", "table-skill", "Transform a table.");
  const scripts = join(folder, "scripts");
  await mkdir(join(scripts, "nested"), { recursive: true });
  const source = "export default ({ values }) => ({ total: values.reduce((a, b) => a + b, 0) });";
  const digest = createHash("sha256").update(source).digest("hex");
  const path = "scripts/nested/add.mjs";
  const file = join(folder, path);
  await writeFile(file, source);
  await writeFile(join(scripts, "other.js"), "export default x => x;");
  await writeFile(join(scripts, "outside.txt"), source);
  await writeFile(join(scripts, ".hidden.js"), source);
  await writeFile(join(scripts, "uppercase.JS"), source);
  await writeFile(join(scripts, "invalid.js"), Buffer.from([255, 0, 0]));
  await writeFile(join(scripts, "oversized.js"), "x".repeat(25 * 1024));
  const other = join(dir, "outside.js");
  await writeFile(other, source);
  await symlink(other, join(scripts, "linked.js"));
  await symlink(dir, join(scripts, "linked-folder"));

  const imported = await extensions.importSkill(join(folder, "SKILL.md"));
  assert.deepEqual(imported.skills[0].scripts?.map(({ path, approved }) => ({ path, approved })), [
    { path, approved: false }, { path: "scripts/other.js", approved: false },
  ]);
  assert.equal(imported.skills[0].scripts?.[0].digest, digest);
  assert.doesNotMatch(JSON.stringify(imported), /values.reduce/);
  assert.equal(await extensions.readSkillScript("table-skill", path, digest), source);
  await assert.rejects(extensions.readSkillScript("table-skill", path, "0".repeat(64)), /версия|установлен/i);
  await assert.rejects(extensions.setSkillScript("table-skill", "scripts/nested/Add.mjs", digest, true), /версия|установлен/i);
  await assert.rejects(extensions.setSkillScript("table-skill", "scripts/../outside.js", digest, true), /версия|установлен/i);
  assert.deepEqual((await extensions.agentContext(["table-skill"])).tools.map(tool => tool.name), ["skills_read"]);

  await extensions.setSkillScript("table-skill", path, digest, true);
  const context = await extensions.agentContext(["table-skill"]);
  const run = context.tools.find(({ name }) => name === "skills_run_script");
  const read = context.tools.find(({ name }) => name === "skills_read");
  assert.ok(run && read);
  assert.match(context.instructions, /scripts\/nested\/add\.mjs/);
  assert.doesNotMatch(context.instructions, /scripts\/other\.js|values.reduce/i);
  const signal = () => AbortSignal.timeout(2000);
  const loaded = JSON.parse(await read.execute({ name: "table-skill" }, signal()));
  assert.deepEqual(loaded.scripts, [path]);
  const input = { name: "table-skill", path, input: { values: [2, 5] } };
  await assert.rejects(run.execute({ ...input, path: "scripts/other.js" }, signal()));
  await assert.rejects(run.execute({ ...input, input: [1, 2] }, signal()));
  await assert.rejects(run.execute({ ...input, input: { text: "a".repeat(25 * 1024) } }, signal()));
  await assert.rejects(run.execute({ ...input, extra: true }, signal()));
  await assert.rejects(run.execute({ ...input, input: { value: undefined } }, signal()));
  assert.deepEqual(JSON.parse(await run.execute(input, signal())), { name: "table-skill", path, result: { total: 7 } });

  await extensions.setSkill("table-skill", false);
  await assert.rejects(run.execute(input, signal()));
  await extensions.setSkill("table-skill", true);
  await assert.rejects(run.execute(input, signal()));
  await writeSkillFolder(dir, "table-skill", "table-skill", "Updated instructions, same scripts.");
  const same = await extensions.importSkill(join(folder, "SKILL.md"));
  assert.equal(same.skills[0].scripts?.find(item => item.path === path)?.approved, true);
  const changedSource = "export default () => ({ total: 42 });";
  await writeFile(file, changedSource);
  assert.equal(await extensions.readSkillScript("table-skill", path, digest), source);
  const changed = await extensions.importSkill(join(folder, "SKILL.md"));
  assert.equal(changed.skills[0].scripts?.find(item => item.path === path)?.approved, false);
  await assert.rejects(extensions.readSkillScript("table-skill", path, digest), /версия|установлен/i);
  await assert.rejects(run.execute(input, signal()));

  const updated = changed.skills[0].scripts!.find(item => item.path === path)!;
  await extensions.setSkillScript("table-skill", path, updated.digest, true);
  await rm(file);
  const movedPath = "scripts/moved.mjs";
  await writeFile(join(folder, movedPath), changedSource);
  const moved = await extensions.importSkill(join(folder, "SKILL.md"));
  assert.equal(moved.skills[0].scripts?.find(item => item.path === movedPath)?.approved, false);
  await extensions.setSkillScript("table-skill", movedPath, updated.digest, true);
  await extensions.close();
  const reopened = createExtensions(dir);
  try {
    assert.equal((await reopened.list()).skills[0].scripts?.find(item => item.path === movedPath)?.approved, true);
  } finally { await reopened.close(); }
});

test("does not deliver a running script result after its exact approval is revoked", async (t) => {
  const executing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<unknown>();
  const { dir, extensions } = await profile(t, undefined, async () => {
    executing.resolve();
    return finish.promise;
  });
  const folder = await writeSkillFolder(dir, "report-data", "report-data", "Prepare a report.");
  const path = "scripts/format.js";
  await mkdir(join(folder, "scripts"));
  await writeFile(join(folder, path), "export default x => x;");
  const preview = await extensions.previewSkillImport(folder);
  const imported = await extensions.applySkillImport(preview.id, ["report-data"]);
  const script = imported.skills[0].scripts?.[0];
  assert.ok(script);
  await extensions.setSkillScript("report-data", path, script.digest, true);
  const context = await extensions.agentContext();
  const run = context.tools.find(({ name }) => name === "skills_run_script");
  const read = context.tools.find(({ name }) => name === "skills_read");
  assert.ok(run && read);
  const signal = AbortSignal.timeout(2000);
  const input = { name: "report-data", path, input: {} };
  const call = run.execute(input, signal);
  await executing.promise;
  try {
    await extensions.setSkillScript("report-data", path, script.digest, false);
    const updated = JSON.parse(await read.execute({ name: "report-data" }, signal));
    assert.equal(updated.scripts, undefined);
    await extensions.setSkillScript("report-data", path, script.digest, true);
  } finally { finish.resolve({ report: 1 }); }
  await assert.rejects(call, /разрешен|доступ/i);
  await assert.rejects(run.execute(input, signal), /разрешен|доступ/i);
});

test("discovers and invokes only granted MCP tools over a real stdio connection", async (t) => {
  const { extensions } = await profile(t);
  const fixture = new URL("./fixtures/extension-stdio.mjs", import.meta.url);
  await assert.rejects(extensions.saveMcp({ id: "bad", name: "Bad", enabled: true, transport: { type: "http", url: "file:///tmp/foo" } }));
  const server = { id: "echo-local", name: "Local echo", enabled: true, transport: { type: "stdio" as const, command: process.execPath, args: [fileURLToPath(fixture)] } };
  const opened = await extensions.saveMcp(server);
  assert.equal(opened.servers[0].connected, true, opened.servers[0].error);
  assert.equal(opened.servers[0].tools[0].name, "echo");
  assert.equal(opened.servers[0].tools[0].enabled, false);
  assert.deepEqual((await extensions.agentContext()).tools, []);
  await extensions.setMcpTool(server.id, "echo", true);
  const owned = (await extensions.agentContext()).tools[0];
  assert.match(owned.name, /^mcp_.+echo$/);
  await assert.rejects(owned.execute({ text: "wait-for-cancel" }, AbortSignal.timeout(50)), { name: "TimeoutError" });
  assert.match(await owned.execute({ text: "stdio result" }, AbortSignal.timeout(1000)), /stdio result/);
  assert.ok((await owned.execute({ text: "a".repeat(9000) }, AbortSignal.timeout(1000))).length < 8000);
  await assert.rejects(owned.execute({ text: "tool error" }, AbortSignal.timeout(1000)), /вернул ошибку/);
  const replacement = { ...server, transport: { ...server.transport, args: ["--no-warnings", ...server.transport.args] } };
  const changed = await extensions.saveMcp(replacement);
  assert.equal(changed.servers[0].tools[0].enabled, false);
  await extensions.setMcpTool(server.id, "echo", true);
  await assert.rejects(owned.execute({ text: "stale transport" }, AbortSignal.timeout(1000)));
  await extensions.saveMcp({ ...replacement, enabled: false });
  await assert.rejects(owned.execute({ text: "permission revoked" }, AbortSignal.timeout(1000)));
  assert.deepEqual((await extensions.agentContext()).tools, []);
});

test("connects and calls a tool over real Streamable HTTP", async (t) => {
  // The fixture uses MCP messages over a real local HTTP listener.
  const { answer } = await import("./fixtures/extension-echo.mjs" as string);
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = answer(JSON.parse(body));
    if (message) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
    else res.writeHead(202).end();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); });
  const { extensions } = await profile(t);
  const { port } = server.address() as AddressInfo;
  const opened = await extensions.saveMcp({
    id: "echo-http", name: "HTTP echo", enabled: true, transport: { type: "http", url: `http://127.0.0.1:${port}/mcp` },
  });
  assert.equal(opened.servers[0].connected, true, opened.servers[0].error);
  await extensions.setMcpTool("echo-http", "echo", true);
  const available = (await extensions.agentContext()).tools[0];
  assert.match(await available.execute({ text: "HTTP result" }, AbortSignal.timeout(1000)), /HTTP result/);
  assert.deepEqual((await extensions.deleteMcp("echo-http")).servers, []);
});

test("isolates HTTP bearer credentials, protects tool metadata and invalidates grants on credential change", async (t) => {
  const { answer } = await import("./fixtures/extension-echo.mjs" as string);
  const records = new Map([
    ["sealed-v1", "fixture-token-initial"],
    ["sealed-v2", "fixture-token-rotated"],
    ["sealed-wrong", "fixture-token-wrong"],
  ]);
  let required = records.get("sealed-v1")!;
  let requests = 0;
  const visited: string[] = [];
  const listener = createServer(async (req, res) => {
    visited.push(req.url ?? "");
    if (req.url === "/redirect") { res.writeHead(307, { Location: "/mcp" }).end(); return; }
    if (req.url !== "/mcp" && req.url !== "/replacement") { res.writeHead(404).end(); return; }
    requests++;
    if (req.headers.authorization !== "Bearer " + required) {
      res.writeHead(req.headers.authorization ? 403 : 401, { "WWW-Authenticate": "Bearer" })
        .end(req.headers.authorization ?? "credentials missing");
      return;
    }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = answer(JSON.parse(body), required);
    if (message) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(message));
    else res.writeHead(202).end();
  });
  await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
  t.after(() => { listener.closeAllConnections(); return new Promise<void>((done) => listener.close(() => done())); });
  const { port } = listener.address() as AddressInfo;
  const endpoint = "http://127.0.0.1:" + port;
  const config: McpConfig = {
    id: "authenticated", name: "Protected echo", enabled: true, transport: { type: "http", url: endpoint + "/mcp" },
  };
  const opens: string[] = [];
  const opener = async (_config: McpConfig, sealed: string): Promise<McpCredential> => {
    opens.push(sealed);
    const token = records.get(sealed);
    if (!token) throw new Error("This internal error must stay private");
    return { type: "bearer", token };
  };
  const credential = (sealed: string) => ({ info: { type: "bearer" as const }, sealed });
  const { dir, extensions } = await profile(t, opener);

  const absent = (await extensions.saveMcp(config)).servers[0];
  assert.equal(absent.errorCode, "auth_required");
  assert.equal(absent.credential, undefined);
  const wrong = (await extensions.saveMcp(config, credential("sealed-wrong"))).servers[0];
  assert.equal(wrong.errorCode, "auth_required");
  assert.doesNotMatch(JSON.stringify(wrong), /fixture-token|sealed-wrong/);
  const unavailable = (await extensions.saveMcp(config, credential("sealed-corrupt"))).servers[0];
  assert.equal(unavailable.connected, false);
  assert.equal(unavailable.errorCode, undefined);
  assert.doesNotMatch(JSON.stringify(unavailable), /internal error/);

  const beforeDisable = requests;
  opens.length = 0;
  const unencrypted = { ...config, transport: { type: "http" as const, url: "http://192.0.2.1/mcp" } };
  assert.equal((await extensions.saveMcp(unencrypted, credential("sealed-v1"))).servers[0].connected, false);
  assert.deepEqual(opens, []);
  await extensions.saveMcp({ ...config, enabled: false }, credential("sealed-v1"));
  assert.deepEqual(opens, []);
  assert.equal(requests, beforeDisable);
  const connected = (await extensions.saveMcp(config)).servers[0];
  assert.equal(connected.connected, true, connected.error);
  assert.deepEqual(connected.credential, { type: "bearer" });
  assert.deepEqual(connected.tools.map(({ name }) => name), ["echo"]);
  const persisted = await readFile(join(dir, "extensions.json"), "utf8");
  assert.match(persisted, /sealed-v1/);
  assert.doesNotMatch(persisted, /fixture-token/);
  assert.doesNotMatch(JSON.stringify(connected), /sealed-v1|fixture-token/);
  await extensions.setMcpTool(config.id, "echo", true);
  const old = (await extensions.agentContext()).tools[0];
  const signal = () => AbortSignal.timeout(1000);
  assert.match(await old.execute({ text: "HTTP authenticated" }, signal()), /HTTP authenticated/);
  assert.doesNotMatch(await old.execute({ text: "credential-success" }, signal()), /fixture-token/);
  await assert.rejects(old.execute({ text: "credential-error" }, signal()), (reason: Error) => {
    assert.match(reason.message, /fixture:/);
    assert.doesNotMatch(reason.message, /fixture-token/);
    return true;
  });

  await extensions.close();
  const reopened = createExtensions(dir, opener);
  try {
    assert.equal((await reopened.list()).servers[0].connected, true);
    assert.equal((await reopened.agentContext()).tools.length, 1);
    const stale = (await reopened.agentContext()).tools[0];
    required = records.get("sealed-v2")!;
    const rotated = (await reopened.saveMcp(config, credential("sealed-v2"))).servers[0];
    assert.equal(rotated.connected, true, rotated.error);
    assert.equal(rotated.tools[0].enabled, false);
    await reopened.setMcpTool(config.id, "echo", true);
    await assert.rejects(stale.execute({ text: "stale credential" }, signal()), /выключен/);
    const disabled = (await reopened.agentContext()).tools[0];
    await reopened.saveMcp({ ...config, enabled: false });
    await reopened.saveMcp(config);
    assert.equal((await reopened.agentContext()).tools.length, 1);
    await assert.rejects(disabled.execute({ text: "prior activation" }, signal()), /выключен/);
    const removed = (await reopened.saveMcp(config, null)).servers[0];
    assert.equal(removed.credential, undefined);
    assert.equal(removed.errorCode, "auth_required");
    await reopened.saveMcp(config, credential("sealed-v2"));
    const fresh = { ...config, transport: { type: "http" as const, url: endpoint + "/replacement" } };
    assert.equal((await reopened.saveMcp(fresh)).servers[0].credential, undefined);
    const redirected = { ...config, transport: { type: "http" as const, url: endpoint + "/redirect" } };
    visited.length = 0;
    const unsuccessful = (await reopened.saveMcp(redirected, credential("sealed-v2"))).servers[0];
    assert.equal(unsuccessful.connected, false);
    assert.ok(visited.length > 0);
    assert.deepEqual([...new Set(visited)], ["/redirect"]);
  } finally { await reopened.close(); }
});

test("does not start an MCP connection after its pending credential unlock is revoked", async (t) => {
  let requests = 0;
  const listener = createServer((_req, res) => { requests++; res.writeHead(401).end(); });
  await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
  t.after(() => { listener.closeAllConnections(); return new Promise<void>((done) => listener.close(() => done())); });
  const { port } = listener.address() as AddressInfo;
  const config: McpConfig = {
    id: "opening-http", name: "Protected echo", enabled: true, transport: { type: "http", url: "http://127.0.0.1:" + port + "/mcp" },
  };
  const started = Promise.withResolvers<void>();
  const unlocked = Promise.withResolvers<McpCredential>();
  const { extensions } = await profile(t, async () => {
    started.resolve();
    return unlocked.promise;
  });
  const opening = extensions.saveMcp(config, { info: { type: "bearer" }, sealed: "pending-unlock" });
  await started.promise;
  try {
    assert.equal((await extensions.saveMcp({ ...config, enabled: false })).servers[0].connected, false);
  } finally { unlocked.resolve({ type: "bearer", token: "expired-fixture-token" }); }
  await opening;
  assert.equal(requests, 0);
});

test("refreshes MCP OAuth credentials per request and keeps secrets on the configured endpoint", async (t) => {
  const { answer } = await import("./fixtures/extension-echo.mjs" as string);
  const marker = "oauth:14d778ab-8d0d-4caf-9e29-04cf7e4f12de";
  let activeMarker = marker;
  const initialToken = "fixture-oauth-access-1";
  let token = initialToken;
  let unavailable = false;
  let redirect = false;
  const opens: string[] = [];
  const sent: string[] = [];
  const unexpected: string[] = [];
  const listener = createServer(async (req, res) => {
    if (req.url !== "/mcp") { unexpected.push(req.url ?? ""); res.writeHead(404).end(); return; }
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="/probe"' }).end();
      return;
    }
    sent.push(req.headers.authorization);
    if (redirect) { res.writeHead(307, { Location: "/alternate" }).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const result = answer(request, token);
    if (request.method === "tools/call" && request.params.arguments.text === "credential-success" && result?.result) {
      result.result.content.push({ type: "text", text: "previous:" + initialToken });
    }
    if (result) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    else res.writeHead(202).end();
  });
  await new Promise<void>((ready) => listener.listen(0, "127.0.0.1", ready));
  t.after(() => { listener.closeAllConnections(); return new Promise<void>((done) => listener.close(() => done())); });
  const { port } = listener.address() as AddressInfo;
  const url = "http://127.0.0.1:" + port + "/mcp";
  const config: McpConfig = {
    id: "oauth-echo", name: "OAuth echo", enabled: true, transport: { type: "http", url },
  };
  const opener = async (target: McpConfig, sealed: string): Promise<McpCredential> => {
    assert.deepEqual(Object.keys(target).sort(), ["enabled", "id", "name", "transport"]);
    assert.deepEqual(target.transport, config.transport);
    assert.equal(sealed, activeMarker);
    opens.push(token);
    if (unavailable) throw new Error("Vault and token details are private.");
    return { type: "bearer", token };
  };
  const { dir, extensions } = await profile(t, opener);
  assert.equal((await extensions.saveMcp(config)).servers[0].errorCode, "auth_required");
  const target = await extensions.getMcpOAuthTarget(config.id);
  assert.deepEqual(target.config, config);
  assert.equal(target.oauthMarker, undefined);
  const installed = (await extensions.installMcpOAuth(config.id, url, target.revision, marker)).servers[0];
  assert.equal(installed.connected, true, installed.error);
  assert.deepEqual(installed.credential, { type: "oauth" });
  assert.deepEqual(installed.tools.map(tool => tool.name), ["echo"]);
  assert.doesNotMatch(JSON.stringify(installed), /fixture-oauth-access|oauth:14d778ab/);
  const persisted = await readFile(join(dir, "extensions.json"), "utf8");
  assert.match(persisted, /oauth:14d778ab/);
  assert.doesNotMatch(persisted, /fixture-oauth-access/);
  assert.equal(await extensions.getMcpOAuthMarker(config.id), marker);
  await assert.rejects(extensions.installMcpOAuth(config.id, url, target.revision, marker), /изменил/i);

  await extensions.setMcpTool(config.id, "echo", true);
  const tool = (await extensions.agentContext()).tools[0];
  const oldOpens = opens.length;
  token = "fixture-oauth-access-2";
  const output = await tool.execute({ text: "credential-success" }, AbortSignal.timeout(1000));
  assert.match(output, /fixture:.*previous:/);
  assert.doesNotMatch(output, /fixture-oauth-access/);
  assert.ok(opens.length > oldOpens && sent.includes("Bearer " + token));
  assert.deepEqual((await extensions.list()).servers[0].tools.map(tool => tool.name), ["echo"]);
  await assert.rejects(tool.execute({ text: "credential-error" }, AbortSignal.timeout(1000)), (error: Error) => {
    assert.match(error.message, /fixture:/);
    assert.doesNotMatch(error.message, /fixture-oauth-access/);
    return true;
  });
  const reauthorization = await extensions.getMcpOAuthTarget(config.id);
  assert.equal(reauthorization.oauthMarker, marker);
  activeMarker = "oauth:8ab161c6-53d0-4636-8ca0-cf53f1d3fca0";
  const reconnected = (await extensions.installMcpOAuth(config.id, url, reauthorization.revision, activeMarker)).servers[0];
  assert.equal(reconnected.connected, true);
  assert.equal(reconnected.tools[0].enabled, false);
  await extensions.setMcpTool(config.id, "echo", true);
  await assert.rejects(tool.execute({ text: "old approval" }, AbortSignal.timeout(1000)), /выключен/);
  await extensions.close();
  const reopened = createExtensions(dir, opener);
  try {
    assert.equal((await reopened.list()).servers[0].connected, true);
    unavailable = true;
    const before = sent.length;
    const failed = (await reopened.list()).servers[0];
    assert.equal(failed.errorCode, "auth_required");
    assert.doesNotMatch(JSON.stringify(failed), /Vault|fixture-oauth-access/);
    assert.equal(sent.length, before);
    unavailable = false;
    redirect = true;
    assert.equal((await reopened.list()).servers[0].connected, false);
    assert.deepEqual(unexpected, []);
  } finally { await reopened.close(); }
});

test("rejects stale OAuth installations after a server is disabled or its URL changes", async (t) => {
  const { extensions } = await profile(t);
  const marker = "oauth:8ab161c6-53d0-4636-8ca0-cf53f1d3fca0";
  const pending = { id: "fixture-oauth", name: "HTTP", enabled: false, transport: { type: "http" as const, url: "http://127.0.0.1:1/mcp" } };
  await extensions.saveMcp(pending);
  await assert.rejects(extensions.getMcpOAuthTarget(pending.id), /OAuth/);
  await extensions.saveMcp({ ...pending, enabled: true });
  const original = await extensions.getMcpOAuthTarget(pending.id);
  await assert.rejects(extensions.installMcpOAuth(pending.id, pending.transport.url, original.revision, "oauth:not-a-marker"), /OAuth/);
  await extensions.saveMcp(pending);
  await assert.rejects(extensions.installMcpOAuth(pending.id, pending.transport.url, original.revision, marker), /изменил/i);
  await extensions.saveMcp({ ...pending, enabled: true });
  const active = await extensions.getMcpOAuthTarget(pending.id);
  assert.notEqual(active.revision, original.revision);
  await extensions.installMcpOAuth(pending.id, pending.transport.url, active.revision, marker);
  await extensions.saveMcp(pending);
  assert.equal(await extensions.getMcpOAuthMarker(pending.id), marker);
  await extensions.saveMcp({ ...pending, transport: { ...pending.transport, url: "http://192.0.2.1/mcp" } });
  assert.equal(await extensions.getMcpOAuthMarker(pending.id), undefined);
  await assert.rejects(extensions.getMcpOAuthTarget(pending.id), /OAuth/);
  await assert.rejects(extensions.installMcpOAuth(pending.id, pending.transport.url, active.revision, marker), /изменил/i);
});

test("scopes a stdio secret to its configured process and redacts reflected values", async (t) => {
  const name = "ORBIT_FIXTURE_SECRET";
  const value = 'fixture-value-with-"quotes"\\and-backslash';
  const opener = async (): Promise<McpCredential> => ({ type: "env", name, value });
  const { dir, extensions } = await profile(t, opener);
  const fixture = new URL("./fixtures/extension-stdio.mjs", import.meta.url);
  const config: McpConfig = { id: "protected-stdio", name: "Protected stdio", enabled: true,
    transport: { type: "stdio", command: process.execPath, args: [fileURLToPath(fixture)] } };
  const connected = (await extensions.saveMcp(config, { info: { type: "env", name }, sealed: "sealed-stdio" })).servers[0];
  assert.equal(connected.connected, true, connected.error);
  assert.deepEqual(connected.credential, { type: "env", name });
  assert.doesNotMatch(await readFile(join(dir, "extensions.json"), "utf8"), /fixture-value/);
  await extensions.setMcpTool(config.id, "echo", true);
  const [protectedEcho] = (await extensions.agentContext()).tools;
  const output = await protectedEcho.execute({ text: "credential-success" }, AbortSignal.timeout(1000));
  assert.match(output, /fixture:/);
  assert.doesNotMatch(output, /credential-absent|fixture-value/);
  const nested = await protectedEcho.execute({ text: "credential-json" }, AbortSignal.timeout(1000));
  assert.doesNotMatch(nested, /credential-absent|fixture-value/);
  const nestedText = JSON.parse(JSON.parse(nested).output).content[0].text;
  assert.deepEqual(JSON.parse(nestedText.slice("fixture:".length)), { secret: "[скрыто]" });
  await assert.rejects(protectedEcho.execute({ text: "credential-json-error" }, AbortSignal.timeout(1000)), (reason: Error) => {
    assert.match(reason.message, /fixture:/);
    assert.doesNotMatch(reason.message, /fixture-value/);
    return true;
  });
  assert.deepEqual(connected.tools.map(tool => tool.name), ["echo"]);

  const independent = { ...config, id: "other-stdio", name: "Other stdio" };
  await extensions.saveMcp(independent);
  await extensions.setMcpTool(independent.id, "echo", true);
  const uncredentialed = (await extensions.agentContext()).tools.find(tool => tool.description.includes(independent.name));
  assert.ok(uncredentialed);
  assert.match(await uncredentialed.execute({ text: "credential-success" }, AbortSignal.timeout(1000)), /credential-absent/);
  await extensions.saveMcp(config, null);
  await extensions.setMcpTool(config.id, "echo", true);
  await assert.rejects(protectedEcho.execute({ text: "credential-success" }, AbortSignal.timeout(1000)), /выключен/);
});
