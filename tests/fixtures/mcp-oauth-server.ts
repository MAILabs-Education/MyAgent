import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export async function startMcpOAuthFixture(initialExpiresIn = 1) {
  let origin = "";
  let registered = 0;
  let challenge = "";
  let firstTokenExpiresAt = 0;
  const exchanges: URLSearchParams[] = [];
  const paths: string[] = [];
  const settings = {
    tokenPath: "/token", resourcePath: "/mcp", adoptedIssuer: undefined as string | undefined,
    issuerPath: "", metadataRedirect: false,
  };
  const server = createServer(async (req, res) => {
    paths.push(req.url ?? "");
    let text = "";
    for await (const chunk of req) text += chunk;
    const send = (value: object) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (req.url === "/mcp") {
      const current = req.headers.authorization === "Bearer new-token" ||
        (req.headers.authorization === "Bearer first-token" && Date.now() < firstTokenExpiresAt);
      if (!current) return res.writeHead(401, {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/resource-metadata", scope="tools:read"`,
      }).end();
      if (req.method !== "POST") return res.writeHead(405).end();
      const message = JSON.parse(text);
      if (message.id === undefined) return res.writeHead(202).end();
      let result: object;
      switch (message.method) {
        case "initialize":
          result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-fixture", version: "1.0.0" } };
          break;
        case "tools/list":
          result = { tools: [{ name: "echo", description: "Repeat a test string", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] };
          break;
        case "tools/call":
          result = { content: [{ type: "text", text: String(message.params.arguments.text) }] };
          break;
        default: return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unsupported fixture method" } });
      }
      return send({ jsonrpc: "2.0", id: message.id, result });
    }
    if (req.url === "/resource-metadata") {
      if (settings.metadataRedirect) return res.writeHead(307, { Location: "/resource-document" }).end();
      return send({ resource: origin + settings.resourcePath, authorization_servers: [settings.adoptedIssuer ?? origin], scopes_supported: ["tools:read", "tools:write"] });
    }
    if (req.url === "/.well-known/oauth-authorization-server") return send({
      issuer: origin + settings.issuerPath, authorization_endpoint: origin + "/authorize", token_endpoint: origin + settings.tokenPath,
      registration_endpoint: origin + "/register", response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    });
    if (req.url === "/register") {
      registered++;
      const body = JSON.parse(text);
      assert.equal(body.token_endpoint_auth_method, "none");
      assert.match(body.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\//);
      return send({ ...body, client_id: "registered-fixture" });
    }
    if (req.url === settings.tokenPath) {
      const form = new URLSearchParams(text);
      exchanges.push(form);
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, undefined);
      assert.equal(form.get("resource"), origin + "/mcp");
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "first-refresh");
        return send({ access_token: "new-token", token_type: "Bearer", refresh_token: "new-refresh", expires_in: 240 });
      }
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("code"), "test-code");
      assert.match(form.get("client_id") ?? "", /fixture/);
      assert.equal(createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url"), challenge);
      firstTokenExpiresAt = Date.now() + initialExpiresIn * 1000;
      return send({ access_token: "first-token", token_type: "Bearer", refresh_token: "first-refresh", expires_in: initialExpiresIn });
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  function callback(authorization: URL) {
    assert.equal(authorization.origin, origin);
    assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorization.searchParams.get("response_type"), "code");
    assert.equal(authorization.searchParams.get("resource"), origin + "/mcp");
    assert.equal(authorization.searchParams.get("scope"), "tools:read");
    challenge = authorization.searchParams.get("code_challenge") ?? "";
    const url = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    url.searchParams.set("state", authorization.searchParams.get("state") ?? "");
    url.searchParams.set("iss", origin);
    url.searchParams.set("code", "test-code");
    return url;
  }

  return {
    url: `${origin}/mcp`, origin, settings, callback, exchanges, paths,
    async authorizeInBrowser(url: URL) { assert.equal((await fetch(callback(url))).status, 200); },
    refreshCount() { return exchanges.filter((form) => form.get("grant_type") === "refresh_token").length; },
    get registrations() { return registered; },
    close() {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    },
  };
}
