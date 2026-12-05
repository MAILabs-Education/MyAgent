import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { registerAuth } from "../src/server/auth/index.js";

const origin = "http://127.0.0.1:4173";
const issuer = "https://auth.openai.com";
const tokenEndpoint = issuer + "/api/accounts/oauth/token";
const revocationEndpoint = issuer + "/api/accounts/oauth/revoke";
const jwksUri = issuer + "/.well-known/jwks.json";
const issuerKeys = generateKeyPair("RS256");
const fullScope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "orbit-auth-test-"));
  const apps: ReturnType<typeof Fastify>[] = [];
  t.after(async () => {
    await Promise.all(apps.map((app) => app.close()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const clock = { now: Date.now() };
  const { privateKey, publicKey } = await issuerKeys;
  const jwk = { ...await exportJWK(publicKey), kid: "test-key", alg: "RS256" };
  const behavior = {
    scope: fullScope,
    nonce: "",
    subject: "subject-1",
    tokenTtl: 3_600,
    refreshError: "",
    revokeStatus: 200,
  };
  const calls: { url: string; params: URLSearchParams }[] = [];
  const signOuts: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const params = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ url, params });
    if (url === issuer + "/.well-known/openid-configuration") {
      return Response.json({ issuer, jwks_uri: jwksUri, revocation_endpoint: revocationEndpoint });
    }
    if (url === jwksUri) return Response.json({ keys: [jwk] });
    if (url === revocationEndpoint) return new Response(null, { status: behavior.revokeStatus });
    assert.equal(url, tokenEndpoint, "Tests must not access the network");
    if (params.get("grant_type") === "refresh_token") {
      if (behavior.refreshError) return Response.json({ error: behavior.refreshError }, { status: 400 });
      return Response.json({ access_token: "next-access", refresh_token: "next-refresh", expires_in: 3_600 });
    }
    const idToken = await new SignJWT({
      nonce: behavior.nonce,
      name: "Test User",
      email: "fixture@example.test",
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer)
      .setAudience(params.get("client_id")!)
      .setSubject(behavior.subject)
      .setIssuedAt(Math.floor(clock.now / 1000))
      .setExpirationTime(Math.floor(clock.now / 1000) + 600)
      .sign(privateKey);
    return Response.json({
      id_token: idToken,
      access_token: "test-access",
      refresh_token: "test-refresh",
      expires_in: behavior.tokenTtl,
      token_type: "Bearer",
      scope: behavior.scope,
    });
  };

  async function createApp() {
    const app = Fastify();
    apps.push(app);
    const auth = await registerAuth(app, {
      dataDir,
      origin,
      fetch: fetcher,
      now: () => clock.now,
      onSignOut: (id) => { signOuts.push(id); },
    });
    app.get("/mock-protected", async (request) => {
      // This probe is registered only in tests to assert which auth context reaches a server route.
      const { id, accessToken } = await auth.requireAccount(request);
      return { id, refreshed: accessToken === "next-access" };
    });
    return app;
  }

  return { app: await createApp(), createApp, calls, clock, behavior, dataDir, signOuts };
}

function cookies(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
}

async function begin(
  env: Awaited<ReturnType<typeof fixture>>,
  body: object = {},
  sessionCookie?: string,
) {
  const start = await env.app.inject({
    method: "POST",
    url: "/auth/start",
    headers: sessionCookie ? { cookie: sessionCookie } : {},
    payload: body,
  });
  assert.equal(start.statusCode, 200);
  const url = new URL(start.json().url);
  const binding = cookies(start.headers["set-cookie"]).find((header) => header.startsWith("orbit_oauth="));
  assert.ok(binding);
  assert.match(binding, /HttpOnly; SameSite=Lax/);
  env.behavior.nonce = url.searchParams.get("nonce")!;
  const callback = new URLSearchParams({ state: url.searchParams.get("state")!, code: "fixture-code" });
  if (url.searchParams.get("client_id") === "dynamic_agent_client") callback.set("client_id", "oaiapp_fixture");
  return {
    url,
    callback,
    complete: (cookie: string = binding.split(";")[0]!) => env.app.inject({
      url: "/auth/callback?" + callback.toString(),
      headers: { cookie },
    }),
  };
}

function sessionCookie(headers: { ["set-cookie"]?: unknown }) {
  const value = cookies(headers["set-cookie"]).find((header) => header.startsWith("orbit_session="));
  assert.ok(value);
  assert.match(value, /HttpOnly; SameSite=Lax/);
  return value.split(";")[0]!;
}

test("validates loopback callback and persists only hashed browser credentials", async (t) => {
  const env = await fixture(t);
  const status = await env.app.inject("/api/session");
  assert.equal(status.json().authenticated, false);
  assert.equal(env.calls.length, 0);
  const pending = await begin(env);
  assert.equal(pending.url.origin, issuer);
  assert.equal(pending.url.searchParams.get("redirect_uri"), origin + "/auth/callback");
  assert.equal(pending.url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(pending.url.searchParams.get("scope"), fullScope);
  assert.equal(pending.url.searchParams.get("resource"), "https://api.openai.com/v1");
  assert.equal(pending.url.searchParams.get("code_challenge_method"), "S256");
  assert.match(pending.url.searchParams.get("ext_agent_host_id") ?? "", /^urn:uuid:/);

  const callback = await pending.complete();
  assert.equal(callback.headers.location, "/");
  const session = sessionCookie(callback.headers);
  const exchange = env.calls.find((call) => call.url === tokenEndpoint)!.params;
  assert.equal(exchange.get("redirect_uri"), pending.url.searchParams.get("redirect_uri"));
  assert.equal(exchange.get("client_id"), "oaiapp_fixture");
  assert.equal(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"), pending.url.searchParams.get("code_challenge"));
  const profile = await env.app.inject({ url: "/api/session", headers: { cookie: session } });
  assert.equal(profile.json().planEnabled, true);
  assert.equal(profile.json().firstPlanUse, true);
  assert.equal(profile.json().account.email, "fixture@example.test");
  assert.doesNotMatch(profile.body, /test-access|test-refresh|eyJ/);
  assert.equal((await env.app.inject({ method: "POST", url: "/api/session/ack", headers: { cookie: session } })).statusCode, 204);
  const saved = join(env.dataDir, "auth", "credentials.json");
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  assert.equal((await stat(join(env.dataDir, "auth"))).mode & 0o777, 0o700);
  assert.equal((await readFile(saved, "utf8")).includes(session.split("=")[1]!), false);

  const restarted = await env.createApp();
  const afterRestart = await restarted.inject({ url: "/api/session", headers: { cookie: session } });
  assert.equal(afterRestart.json().authenticated, true);
  assert.equal(afterRestart.json().firstPlanUse, false);
  const reauth = await begin({ ...env, app: restarted }, {}, session);
  assert.equal(reauth.url.searchParams.get("client_id"), "oaiapp_fixture");
  assert.equal(reauth.url.searchParams.get("ext_agent_host_id"), pending.url.searchParams.get("ext_agent_host_id"));
  assert.equal(reauth.url.searchParams.has("agent_name_hint"), false);
});

test("rejects foreign, replayed, expired and denied callbacks before token exchange", async (t) => {
  const env = await fixture(t);
  const first = await begin(env);
  assert.equal((await first.complete("")).headers.location, "/?auth=invalid");
  assert.deepEqual(env.calls, []);
  assert.equal((await first.complete()).headers.location, "/");
  const successfulCalls = env.calls.length;
  assert.equal((await first.complete()).headers.location, "/?auth=invalid");
  assert.equal(env.calls.length, successfulCalls);

  const denied = await begin(env);
  denied.callback.delete("code");
  denied.callback.set("error", "access_denied");
  assert.equal((await denied.complete()).headers.location, "/?auth=denied");
  const expired = await begin(env);
  env.clock.now += 11 * 60 * 1000;
  assert.equal((await expired.complete()).headers.location, "/?auth=invalid");
  assert.equal(env.calls.length, successfulCalls);
});

test("rejects a verified token with the wrong nonce or a different returning subject", async (t) => {
  const env = await fixture(t);
  const first = await begin(env);
  env.behavior.nonce = "wrong-nonce";
  assert.equal((await first.complete()).headers.location, "/?auth=invalid");
  const callback = await (await begin(env)).complete();
  const session = sessionCookie(callback.headers);
  const reauth = await begin(env);
  env.behavior.subject = "different-subject";
  assert.equal((await reauth.complete()).headers.location, "/?auth=invalid");
  const profile = await env.app.inject({ url: "/api/session", headers: { cookie: session } });
  assert.equal(profile.json().authenticated, true);
});

test("retains identity with disabled plan and prompts consent only on request", async (t) => {
  const env = await fixture(t);
  env.behavior.scope = "openid profile email";
  const callback = await (await begin(env)).complete();
  assert.equal(callback.headers.location, "/?auth=plan-disabled");
  const session = sessionCookie(callback.headers);
  assert.equal((await env.app.inject({ url: "/api/session", headers: { cookie: session } })).json().planEnabled, false);
  const rejected = await env.app.inject({ url: "/mock-protected", headers: { cookie: session } });
  assert.equal(rejected.statusCode, 403);
  assert.equal(rejected.json().code, "PLAN_DISABLED");
  const enabled = await begin(env, { enablePlan: true });
  assert.equal(enabled.url.searchParams.get("prompt"), "consent");
});

test("coalesces rotating refresh and revokes before clearing stored credentials", async (t) => {
  const env = await fixture(t);
  env.behavior.tokenTtl = 55;
  const session = sessionCookie((await (await begin(env)).complete()).headers);
  const results = await Promise.all(Array.from({ length: 5 }, () =>
    env.app.inject({ url: "/mock-protected", headers: { cookie: session } }),
  ));
  assert.ok(results.every((result) => result.statusCode === 200 && result.json().refreshed));
  assert.equal(env.calls.filter((call) => call.params.get("grant_type") === "refresh_token").length, 1);
  const logout = await env.app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: session } });
  assert.equal(logout.json().revoked, true);
  const revoke = env.calls.find((call) => call.url === revocationEndpoint)!.params;
  assert.equal(revoke.get("token"), "next-refresh");
  assert.equal(revoke.get("client_id"), "oaiapp_fixture");
  assert.equal(env.signOuts.length, 1);
  const saved = await readFile(join(env.dataDir, "auth", "credentials.json"), "utf8");
  assert.doesNotMatch(saved, /next-access|next-refresh|test-access|test-refresh|eyJ/);
  assert.match(saved, /oaiapp_fixture/);
  assert.equal((await env.app.inject({ url: "/mock-protected", headers: { cookie: session } })).statusCode, 401);
});

test("clears a session after a terminal refresh failure", async (t) => {
  const env = await fixture(t);
  env.behavior.tokenTtl = 55;
  env.behavior.refreshError = "invalid_grant";
  const session = sessionCookie((await (await begin(env)).complete()).headers);
  const response = await env.app.inject({ url: "/mock-protected", headers: { cookie: session } });
  assert.equal(response.statusCode, 401);
  assert.equal(response.json().code, "AUTH_REQUIRED");
  assert.equal(env.signOuts.length, 1);
  const profile = await env.app.inject({ url: "/api/session", headers: { cookie: session } });
  assert.equal(profile.json().authenticated, false);
  assert.equal(profile.json().savedAccounts.length, 1);
});

test("clears local credentials and reports an unconfirmed remote sign-out", async (t) => {
  const env = await fixture(t);
  env.behavior.revokeStatus = 503;
  const session = sessionCookie((await (await begin(env)).complete()).headers);
  const logout = await env.app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: session } });
  assert.equal(logout.json().revoked, false);
  assert.equal(env.calls.filter((call) => call.url === revocationEndpoint).length, 2);
  const saved = await readFile(join(env.dataDir, "auth", "credentials.json"), "utf8");
  assert.doesNotMatch(saved, /test-access|test-refresh|eyJ/);
  const profile = await env.app.inject({ url: "/api/session", headers: { cookie: session } });
  assert.equal(profile.json().authenticated, false);
});
