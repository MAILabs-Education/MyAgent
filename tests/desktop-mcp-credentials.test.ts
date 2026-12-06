import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMcpCredentialCodec } from "../src/desktop/auth/mcp-credentials.js";
import type { McpConfig } from "../src/shared/desktop.js";

const server: McpConfig = {
  id: "github", name: "GitHub", enabled: true,
  transport: { type: "http", url: "https://github.example/mcp" },
};
const credential = { type: "bearer", token: "fixture-token.alpha" } as const;

function fixtureStorage(available = true) {
  const items = new Map<string, string>();
  return {
    async isAsyncEncryptionAvailable() { return available; },
    async encryptStringAsync(value: string) {
      const handle = randomUUID();
      items.set(handle, value);
      return Buffer.from(handle);
    },
    async decryptStringAsync(encrypted: Buffer) {
      const result = items.get(encrypted.toString());
      if (!result) throw new Error("Missing test item");
      return { result };
    },
  };
}

test("seals MCP credentials and authenticates owner, server ID and exact transport", async () => {
  const codec = createMcpCredentialCodec(fixtureStorage());
  const result = await codec.seal("owner-a", server, credential);
  assert.deepEqual(result.info, { type: "bearer" });
  assert.ok(!JSON.stringify(result).includes(credential.token));
  assert.deepEqual(await codec.open("owner-a", { ...server, enabled: false, name: "Renamed" }, result.sealed), credential);
  await assert.rejects(() => codec.open("owner-b", server, result.sealed), /данные доступа/i);
  await assert.rejects(() => codec.open("owner-a", { ...server, id: "other" }, result.sealed), /данные доступа/i);
  await assert.rejects(() => codec.open("owner-a", {
    ...server, transport: { type: "http", url: "https://github.example/other" },
  }, result.sealed), /данные доступа/i);
});

test("denies mismatched secrets, unsafe env names and cleartext remote credentials", async () => {
  const codec = createMcpCredentialCodec(fixtureStorage());
  const local: McpConfig = { ...server, transport: { type: "stdio", command: "trusted-fixture", args: [] } };
  await assert.rejects(() => codec.seal("owner-a", server, { type: "bearer", token: "secret\r\n" }), /данные доступа/i);
  await assert.rejects(() => codec.seal("owner-a", local, credential), /данные доступа/i);
  await assert.rejects(() => codec.seal("owner-a", local, { type: "env", name: "NODE_OPTIONS", value: "invalid" }), /данные доступа/i);
  await assert.rejects(() => codec.seal("owner-a", {
    ...server, transport: { type: "http", url: "http://localhost.example/mcp" },
  }, credential), /HTTPS/i);
  const accepted = { type: "env", name: "GITHUB_PERSONAL_ACCESS_TOKEN", value: "fixture-local-token" } as const;
  const saved = await codec.seal("owner-a", local, accepted);
  assert.deepEqual(saved.info, { type: "env", name: accepted.name });
  assert.deepEqual(await codec.open("owner-a", local, saved.sealed), accepted);
  await assert.rejects(() => codec.open("owner-a", {
    ...local, transport: { type: "stdio", command: "trusted-fixture", args: ["--other"] },
  }, saved.sealed), /данные доступа/i);
});

test("safe storage failures do not expose credentials", async () => {
  const codec = createMcpCredentialCodec(fixtureStorage(false));
  await assert.rejects(() => codec.seal("owner-a", server, credential), /Связк[ае] ключей/i);
  const unavailable = createMcpCredentialCodec({
    ...fixtureStorage(),
    async encryptStringAsync() { throw new Error(credential.token); },
  });
  await assert.rejects(() => unavailable.seal("owner-a", server, credential),
    (error: Error) => !error.message.includes(credential.token));
});
