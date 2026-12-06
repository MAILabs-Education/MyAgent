import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMcpCredentialCodec } from "../../src/desktop/auth/mcp-credentials.js";
import { createSkillScriptRunner } from "../../src/desktop/extensions/script-runner.js";
import { createWorkerClient } from "../../src/desktop/worker/client.js";
import type { McpConfig } from "../../src/shared/desktop.js";

export async function verifySkillImportWorker(entry: string, dataDir: string, library: string) {
  const ownerId = "a".repeat(43);
  for (const name of ["format-replies", "sample-library"]) {
    const root = join(library, name);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "SKILL.md"), `---\nname: ${name}\ndescription: A packaged Orbit test.\n---\nUse the fixture.\n`);
  }
  const scriptPath = "scripts/normalize.mjs";
  const script = "export default function normalize(input) { return { title: input.title.trim().toUpperCase() }; }";
  await mkdir(join(library, "format-replies", "scripts"));
  await writeFile(join(library, "format-replies", scriptPath), script);
  const worker = createWorkerClient(entry, dataDir, () => {}, async () => {
    throw new Error("The skill fixture does not need credentials");
  });
  try {
    const preview = await worker.request("previewSkillImport", { ownerId, directory: library });
    assert.deepEqual(preview.candidates.map(({ name }) => name).sort(), ["format-replies", "sample-library"]);
    assert.equal(preview.candidates.find(({ name }) => name === "format-replies")?.runnableScripts, 1);
    assert.equal((await worker.request("extensions", { ownerId })).skills.length, 0);
    const chosen = { id: preview.id, names: ["format-replies"] };
    await assert.rejects(() => worker.request("applySkillImport", { ownerId: "b".repeat(43), ...chosen }));
    const installed = await worker.request("applySkillImport", { ownerId, ...chosen });
    assert.deepEqual(installed.skills.map(({ name, enabled }) => ({ name, enabled })), [{ name: "format-replies", enabled: true }]);
    await assert.rejects(() => worker.request("applySkillImport", { ownerId, ...chosen }));
    const stored = installed.skills[0].scripts?.[0];
    assert.ok(stored);
    assert.equal(stored.approved, false);
    assert.equal(stored.path, scriptPath);
    const target = { ownerId, name: "format-replies", path: stored.path, digest: stored.digest };
    assert.equal(await worker.request("readSkillScript", target), script);
    await assert.rejects(() => worker.request("setSkillScript", { ...target, digest: "0".repeat(64), approved: true }));
    const approved = await worker.request("setSkillScript", { ...target, approved: true });
    assert.equal(approved.skills[0].scripts?.[0].approved, true);
  } finally { await worker.close(); }
}

export async function verifySkillScriptRuntime(workerEntry: string) {
  const entry = pathToFileURL(join(dirname(workerEntry), "skill-script-worker.mjs"));
  const run = createSkillScriptRunner(entry);
  const signal = new AbortController().signal;
  assert.deepEqual(await run(
    "export default function (input) { return { title: input.title.toUpperCase(), host: typeof process, network: typeof fetch }; }",
    { title: "Orbit" }, signal,
  ), { title: "ORBIT", host: "undefined", network: "undefined" });
}

export async function verifyMcpWorker(entry: string, dataDir: string) {
  const ownerId = "a".repeat(43);
  const token = "orbit-packaged-fixture-token";
  const encrypted = new Map<string, string>();
  const codec = createMcpCredentialCodec({
    async isAsyncEncryptionAvailable() { return true; },
    async encryptStringAsync(value) {
      const handle = randomUUID();
      encrypted.set(handle, value);
      return Buffer.from(handle);
    },
    async decryptStringAsync(handle) {
      const result = encrypted.get(handle.toString());
      assert.ok(result);
      return { result };
    },
  });
  let opened = 0;
  let initialized = 0;
  let hold: {
    entered: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  } | undefined;
  const createWorker = () => createWorkerClient(entry, dataDir, () => {}, async (request) => {
    assert.equal(request.ownerId, ownerId);
    opened++;
    if (hold) {
      hold.entered.resolve();
      await hold.release.promise;
    }
    return codec.open(request.ownerId, request.config, request.sealed);
  });
  const service = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    let text = "";
    for await (const chunk of request) text += chunk;
    const { id, method, params } = JSON.parse(text);
    if (id === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (method === "initialize") initialized++;
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "protected-fixture", version: "1.0.0" } }
      : { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  let worker = createWorker();
  try {
    const address = service.address();
    assert.ok(address && typeof address !== "string");
    const server: McpConfig = {
      id: "fixture", name: "Protected fixture", enabled: true,
      transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp` },
    };
    const before = await worker.request("saveMcp", { ownerId, server });
    assert.equal(before.servers[0].errorCode, "auth_required");
    assert.equal(opened, 0);
    const credential = await codec.seal(ownerId, server, { type: "bearer", token });
    const configured = await worker.request("saveMcp", { ownerId, server, credential });
    assert.equal(configured.servers[0].connected, true);
    assert.deepEqual(configured.servers[0].credential, { type: "bearer" });
    assert.ok(!JSON.stringify(configured).includes(token));
    assert.ok(opened > 0);
    await worker.request("cancelOwner", { ownerId, disconnect: true });
    const opensBeforeReauth = opened;
    await assert.rejects(() => worker.request("extensions", { ownerId }), /аккаунт/i);
    await assert.rejects(() => worker.request("createChat", { ownerId }), /аккаунт/i);
    assert.equal(opened, opensBeforeReauth);

    await worker.request("activateOwner", { ownerId });
    const beforeLateUnlock = initialized;
    const unlock = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    hold = unlock;
    const discovering = worker.request("extensions", { ownerId });
    try {
      await Promise.race([unlock.entered.promise, discovering.then(() => assert.fail("Expected a pending credential unlock"))]);
      await worker.request("cancelOwner", { ownerId, disconnect: true });
      assert.equal((await discovering).servers[0].connected, false);
    } finally {
      hold = undefined;
      unlock.release.resolve();
    }
    await assert.rejects(() => worker.request("extensions", { ownerId }), /аккаунт/i);
    assert.equal(initialized, beforeLateUnlock);

    await worker.request("activateOwner", { ownerId });
    assert.equal((await worker.request("extensions", { ownerId })).servers[0].connected, true);
    assert.equal(initialized, beforeLateUnlock + 1);
    await worker.close();

    opened = 0;
    worker = createWorker();
    const reopened = await worker.request("extensions", { ownerId });
    assert.equal(reopened.servers[0].connected, true);
    assert.deepEqual(reopened.servers[0].tools.map(({ name }) => name), ["echo"]);
    assert.ok(opened > 0);
    assert.equal((await worker.request("extensions", { ownerId: "b".repeat(43) })).servers.length, 0);
    const settings = await readFile(join(dataDir, "extensions", ownerId, "extensions.json"), "utf8");
    assert.ok(settings.includes(credential.sealed));
    assert.ok(!settings.includes(token));
  } finally {
    await worker.close();
    service.closeAllConnections();
    await new Promise<void>((resolve, reject) => service.close((error) => error ? reject(error) : resolve()));
  }
}
