import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMcpOAuthVault } from "../src/desktop/auth/mcp-oauth-vault.js";
import type { McpConfig } from "../src/shared/desktop.js";
import type { McpOAuthSession } from "../src/desktop/auth/mcp-oauth.js";

const server: McpConfig = {
  id: "fixture", name: "Fixture", enabled: true,
  transport: { type: "http", url: "https://resource.example/mcp" },
};
const initial: McpOAuthSession = {
  issuer: "https://login.example",
  tokenEndpoint: "https://login.example/token",
  resource: "https://resource.example/mcp",
  clientId: "orbit-fixture",
  accessToken: "fixture-access-token",
  refreshToken: "fixture-refresh-token",
  expiresAt: 190_000,
};

async function fixture(t: { after(callback: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "orbit-oauth-vault-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const encrypted = new Map<string, string>();
  const storage = {
    async isAsyncEncryptionAvailable() { return true; },
    async encryptStringAsync(value: string) {
      const handle = randomUUID();
      encrypted.set(handle, value);
      return Buffer.from(handle);
    },
    async decryptStringAsync(handle: Buffer) {
      const result = encrypted.get(handle.toString());
      assert.ok(result);
      return { result };
    },
  };
  return { directory, storage };
}

test("persists OAuth tokens under an opaque per-owner marker bound to the exact MCP URL", async (t) => {
  const { directory, storage } = await fixture(t);
  const make = () => createMcpOAuthVault(directory, storage, async () => assert.fail("Unexpired fixture token"), () => 100_000);
  const marker = await make().stash("alpha", server, initial);
  assert.match(marker, /^oauth:[0-9a-f-]{36}$/u);
  const [file] = await readdir(directory);
  const persisted = await readFile(join(directory, file), "utf8");
  assert.ok(!persisted.includes(initial.accessToken));
  assert.ok(!persisted.includes(initial.refreshToken!));
  assert.deepEqual(await make().access("alpha", server, marker), { type: "bearer", token: initial.accessToken });
  await assert.rejects(() => make().access("beta", server, marker), /войдите|подключ/i);
  await assert.rejects(() => make().access("alpha", { ...server, id: "other" }, marker), /войдите|подключ/i);
  await assert.rejects(() => make().access("alpha", { ...server, transport: { type: "http", url: "https://resource.example/other" } }, marker), /войдите|подключ/i);
  await make().remove("alpha", marker);
  await assert.rejects(() => make().access("alpha", server, marker), /войдите|подключ/i);
});

test("stores public HTTPS authorization for loopback MCP and limits HTTP to the configured origin", async (t) => {
  const { directory, storage } = await fixture(t);
  const make = () => createMcpOAuthVault(directory, storage, async () => assert.fail("Unexpired fixture token"), () => 100_000);
  const resource = "http://127.0.0.1:4173/mcp";
  const local: McpConfig = { ...server, transport: { type: "http", url: resource } };
  const record = { ...initial, resource };

  const publicIssuer = await make().stash("alpha", local, record);
  assert.deepEqual(await make().access("alpha", local, publicIssuer), { type: "bearer", token: initial.accessToken });

  const localIssuer = await make().stash("alpha", local, {
    ...record, issuer: "http://127.0.0.1:4173", tokenEndpoint: "http://127.0.0.1:4173/token",
  });
  assert.deepEqual(await make().access("alpha", local, localIssuer), { type: "bearer", token: initial.accessToken });

  await assert.rejects(() => make().stash("alpha", local, { ...record, issuer: "http://127.0.0.1:4174" }), /OAuth/);
  await assert.rejects(() => make().stash("alpha", local, { ...record, tokenEndpoint: "http://localhost:4173/token" }), /OAuth/);
  await assert.rejects(() => make().stash("alpha", server, { ...initial, tokenEndpoint: "http://127.0.0.1:4173/token" }), /OAuth/);
});

test("coalesces expired OAuth refresh and persists the rotated grant", async (t) => {
  const { directory, storage } = await fixture(t);
  let now = 100_000;
  const rotated = { ...initial, accessToken: "rotated-access", refreshToken: "rotated-refresh", expiresAt: 400_000 };
  let refreshes = 0;
  const make = () => createMcpOAuthVault(directory, storage, async (session) => {
    assert.equal(session.refreshToken, initial.refreshToken);
    refreshes++;
    return rotated;
  }, () => now);
  const vault = make();
  const marker = await vault.stash("alpha", server, initial);
  now = 195_000;
  const sessions = await Promise.all([vault.access("alpha", server, marker), vault.access("alpha", server, marker)]);
  assert.deepEqual(sessions.map(({ token }) => token), [rotated.accessToken, rotated.accessToken]);
  assert.equal(refreshes, 1);
  assert.equal((await make().access("alpha", server, marker)).token, rotated.accessToken);
  assert.equal(refreshes, 1);
});

test("rejects expired grants without a refresh token and disallows replacement of the bound destination", async (t) => {
  const { directory, storage } = await fixture(t);
  const vault = createMcpOAuthVault(directory, storage,
    async (session) => ({ ...session, tokenEndpoint: "https://other.example/token" }), () => 200_000);
  const noRefresh = await vault.stash("alpha", server, { ...initial, refreshToken: undefined });
  await assert.rejects(() => vault.access("alpha", server, noRefresh), /войдите|подключ/i);
  const expired = await vault.stash("alpha", server, initial);
  await assert.rejects(() => vault.access("alpha", server, expired), /войдите|подключ/i);
});
