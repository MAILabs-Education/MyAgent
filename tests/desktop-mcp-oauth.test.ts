import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { authorizeMcpOAuth, refreshMcpOAuth } from "../src/desktop/auth/mcp-oauth.js";
import { startMcpOAuthFixture } from "./fixtures/mcp-oauth-server.js";

async function fixture(t: TestContext) {
  const server = await startMcpOAuthFixture(120);
  t.after(server.close);
  return server;
}

test("registers a public client, completes loopback PKCE and rotates the refresh token", async (t) => {
  const server = await fixture(t);
  const signal = AbortSignal.timeout(10_000);
  let consumed!: URL;
  const session = await authorizeMcpOAuth({ url: `${server.origin}/mcp`, signal, async openExternal(url) {
    assert.equal(url.searchParams.get("client_id"), "registered-fixture");
    consumed = server.callback(url);
    const foreign = new URL(consumed);
    foreign.searchParams.set("state", "foreign-state");
    assert.equal((await fetch(foreign)).status, 400);
    assert.equal((await fetch(consumed)).status, 200);
  } });
  assert.equal(server.registrations, 1);
  assert.equal(session.accessToken, "first-token");
  assert.equal(session.issuer, server.origin);
  assert.equal(session.tokenEndpoint, `${server.origin}/token`);
  assert.equal(session.resource, `${server.origin}/mcp`);
  assert.equal(server.exchanges[0].get("redirect_uri"), consumed.origin + consumed.pathname);
  assert.ok(session.expiresAt && session.expiresAt >= Date.now() + 115_000);
  await assert.rejects(() => fetch(consumed));
  const rotated = await refreshMcpOAuth(session, signal);
  assert.equal(rotated.accessToken, "new-token");
  assert.equal(rotated.refreshToken, "new-refresh");
  assert.equal(rotated.resource, session.resource);
  assert.ok(rotated.expiresAt && rotated.expiresAt >= Date.now() + 235_000);

  const initialized = await fetch(rotated.resource, {
    method: "POST",
    headers: { Authorization: `Bearer ${rotated.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
  });
  assert.equal((await initialized.json()).result.serverInfo.name, "oauth-fixture");

  server.settings.resourcePath = "/changed-resource";
  await assert.rejects(refreshMcpOAuth(rotated, signal), /MCP/);
  server.settings.resourcePath = "/mcp";
  server.settings.tokenPath = "/new-token-endpoint";
  await assert.rejects(refreshMcpOAuth(rotated, signal), /MCP/);
  assert.equal(server.exchanges.length, 2);
});

test("uses a supplied public client ID and declines denied, wrong or missing issuer callbacks", async (t) => {
  const server = await fixture(t);
  for (const change of ["denied", "mismatch", "missing"]) {
    await assert.rejects(authorizeMcpOAuth({ url: `${server.origin}/mcp`, clientId: "fixture-public", signal: AbortSignal.timeout(6000), async openExternal(url) {
      assert.equal(url.searchParams.get("client_id"), "fixture-public");
      const callback = server.callback(url);
      if (change === "denied") {
        callback.searchParams.delete("code");
        callback.searchParams.set("error", "access_denied");
        callback.searchParams.set("error_description", "sensitive-upstream-description");
      } else if (change === "mismatch") callback.searchParams.set("iss", "https://different.example");
      else callback.searchParams.delete("iss");
      await fetch(callback);
    } }), (error: Error) => !error.message.includes("sensitive-upstream-description"));
  }
  assert.equal(server.registrations, 0);
  assert.equal(server.exchanges.length, 0);
});

test("rejects mismatched resources, redirects and unsafe metadata endpoints before browser handoff", async (t) => {
  const server = await fixture(t);
  const signal = AbortSignal.timeout(6000);
  const connect = (url = `${server.origin}/mcp`) => authorizeMcpOAuth({ url, signal, async openExternal() { assert.fail("No browser handoff expected"); } });
  server.settings.resourcePath = "/another-mcp";
  await assert.rejects(connect(), /MCP/);
  server.settings.resourcePath = "/mcp";
  server.settings.metadataRedirect = true;
  await assert.rejects(connect(), /MCP/);
  assert.ok(!server.paths.includes("/resource-document"));
  server.settings.metadataRedirect = false;
  server.settings.issuerPath = "/different-issuer";
  await assert.rejects(connect(), /MCP/);
  server.settings.issuerPath = "";
  server.settings.adoptedIssuer = "https://127.0.0.1";
  await assert.rejects(connect(), /MCP/);
  server.settings.adoptedIssuer = "http://127.0.0.1:1";
  await assert.rejects(connect(), /MCP/);
  await assert.rejects(connect(`${server.origin.replace("://", "://fixture-user:fixture-pass@")}/mcp`), /MCP/);
  assert.equal(server.registrations, 0);
});

test("aborts a browser attempt and cleans up its loopback listener", async (t) => {
  const server = await fixture(t);
  const operation = new AbortController();
  let loopback!: URL;
  await assert.rejects(authorizeMcpOAuth({ url: `${server.origin}/mcp`, signal: operation.signal, async openExternal(url) {
    loopback = server.callback(url);
    operation.abort();
  } }), /прерван|отмен/i);
  assert.equal(server.exchanges.length, 0);
  await assert.rejects(() => fetch(loopback));
});
