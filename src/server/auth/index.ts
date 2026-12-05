import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SessionInfo } from "../../shared/contracts.js";
import { AUTHORIZE_URL, createProvider, DYNAMIC_CLIENT, hasPlanAccess, ProviderError, RESOURCE, SCOPE } from "./provider.js";
import { openAuthStorage, type Registration, type StoredAuth } from "./storage.js";

const SESSION_COOKIE = "orbit_session";
const OAUTH_COOKIE = "orbit_oauth";
const OAUTH_SECONDS = 10 * 60;
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const USAGE_URL = "https://chatgpt.com/settings/usage";

type PendingLogin = {
  nonce: string;
  verifier: string;
  binding: string;
  expiresAt: number;
  registration?: Registration;
};

type AuthOptions = {
  dataDir: string;
  origin: string;
  fetch?: typeof fetch;
  now?: () => number;
  onSignOut?: (accountId: string) => void;
};

export type AuthService = {
  requireAccount(request: FastifyRequest): Promise<{ id: string; accessToken: string }>;
};

class AuthError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

function authRequired() {
  return new AuthError(401, "AUTH_REQUIRED", "Войдите через ChatGPT, чтобы продолжить.");
}

function planDisabled() {
  return new AuthError(403, "PLAN_DISABLED", "Разрешите Orbit использовать ваш план ChatGPT.");
}

function secret(): string {
  return randomBytes(32).toString("base64url");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function matchesCookie(value: string, expectedDigest: string): boolean {
  const actual = Buffer.from(digest(value));
  const expected = Buffer.from(expectedDigest);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function readCookie(request: FastifyRequest, name: string): string {
  const prefix = name + "=";
  return request.headers.cookie?.split(/;\s*/).find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? "";
}

function cookie(name: string, value: string, maxAge: number): string {
  // HTTP loopback is required for this OAuth client. SameSite=Lax allows the top-level callback.
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
}

function browserHeaders(reply: FastifyReply) {
  return reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
}

function validClientId(value: unknown): value is string {
  return typeof value === "string" && value !== DYNAMIC_CLIENT && /^[A-Za-z0-9._-]{1,256}$/.test(value);
}

function startOptions(body: unknown) {
  if (body === undefined) return {};
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AuthError(400, "INVALID_AUTH_OPTIONS", "Некорректные параметры входа.");
  }
  const input = body as Record<string, unknown>;
  if ((input.accountId !== undefined && typeof input.accountId !== "string")
    || (input.newAccount !== undefined && typeof input.newAccount !== "boolean")
    || (input.enablePlan !== undefined && typeof input.enablePlan !== "boolean")
    || (input.accountId && input.newAccount)) {
    throw new AuthError(400, "INVALID_AUTH_OPTIONS", "Некорректные параметры входа.");
  }
  return input as { accountId?: string; newAccount?: boolean; enablePlan?: boolean };
}

export async function registerAuth(app: FastifyInstance, options: AuthOptions): Promise<AuthService> {
  const host = new URL(options.origin);
  if (host.protocol !== "http:" || host.hostname !== "127.0.0.1" || options.origin !== host.origin) {
    throw new Error("ChatGPT sign-in requires an HTTP 127.0.0.1 origin.");
  }
  const now = options.now ?? Date.now;
  const redirectUri = host.origin + "/auth/callback";
  const provider = createProvider(options.fetch ?? fetch, now);
  const storage = await openAuthStorage(options.dataDir);
  let state = storage.initial;
  let update = Promise.resolve();
  const attempts = new Map<string, PendingLogin>();

  // Callback, refresh, acknowledgement and sign-out share one write queue. A concurrent
  // request sees the rotated refresh token before it can attempt its own renewal.
  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = update.then(operation);
    update = result.then(() => undefined, () => undefined);
    return result;
  }

  async function save(next: StoredAuth) {
    await storage.save(next);
    state = next;
  }

  function activeRegistration(request: FastifyRequest): Registration | undefined {
    const { session } = state;
    if (!session || session.expiresAt <= now()
      || !matchesCookie(readCookie(request, SESSION_COOKIE), session.digest)) return;
    return state.registrations.find((registration) => registration.id === session.accountId);
  }

  function replaceRegistration(registration: Registration): Registration[] {
    return state.registrations.map((item) => item.id === registration.id ? registration : item);
  }

  function discardExpiredAttempts(binding: string) {
    for (const [key, attempt] of attempts) {
      if (attempt.expiresAt <= now() || matchesCookie(binding, attempt.binding)) attempts.delete(key);
    }
  }

  app.post("/auth/start", async (request, reply) => {
    browserHeaders(reply);
    const selection = startOptions(request.body);
    const registration = selection.newAccount ? undefined : selection.accountId
      ? state.registrations.find((entry) => entry.id === selection.accountId)
      : activeRegistration(request) ?? state.registrations.at(-1);
    if (selection.accountId && !registration) {
      throw new AuthError(404, "ACCOUNT_NOT_FOUND", "Сохранённый аккаунт не найден.");
    }
    discardExpiredAttempts(readCookie(request, OAUTH_COOKIE));
    if (attempts.size >= 32) {
      throw new AuthError(429, "AUTH_BUSY", "Слишком много попыток входа. Попробуйте чуть позже.");
    }
    const key = secret();
    const nonce = secret();
    const verifier = secret();
    const binding = secret();
    attempts.set(key, { nonce, verifier, binding: digest(binding), registration, expiresAt: now() + OAUTH_SECONDS * 1000 });
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: registration?.clientId ?? DYNAMIC_CLIENT,
      ext_agent_host_id: state.hostId,
      redirect_uri: redirectUri,
      response_type: "code",
      resource: RESOURCE,
      scope: SCOPE,
      state: key,
      nonce,
      code_challenge_method: "S256",
      code_challenge: digest(verifier),
    }).toString();
    if (!registration) url.searchParams.set("agent_name_hint", "Orbit");
    if (selection.enablePlan) url.searchParams.set("prompt", "consent");
    reply.header("Set-Cookie", cookie(OAUTH_COOKIE, binding, OAUTH_SECONDS));
    return { url: url.toString() };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/auth/callback", async (request, reply) => {
    browserHeaders(reply);
    const { state: key, code, error, client_id: returnedClient } = request.query;
    if (typeof key !== "string") return reply.redirect("/?auth=invalid");
    const pending = attempts.get(key);
    if (!pending || pending.expiresAt <= now() || !matchesCookie(readCookie(request, OAUTH_COOKIE), pending.binding)) {
      return reply.redirect("/?auth=invalid");
    }
    attempts.delete(key);
    const clearBinding = cookie(OAUTH_COOKIE, "", 0);
    reply.header("Set-Cookie", clearBinding);
    if (error === "access_denied") return reply.redirect("/?auth=denied");
    const expected = pending.registration?.clientId;
    const clientId = returnedClient === undefined ? expected : returnedClient;
    if (error !== undefined || typeof code !== "string" || !code || !validClientId(clientId)
      || (expected && clientId !== expected)) {
      return reply.redirect("/?auth=invalid");
    }

    return exclusive(async () => {
      try {
        const { subject, profile, tokens } = await provider.exchange({
          code, clientId, nonce: pending.nonce, redirectUri, verifier: pending.verifier,
        });
        if (pending.registration && subject !== pending.registration.subject) {
          return reply.redirect("/?auth=invalid");
        }
        const id = digest(clientId + "\0" + subject);
        const previous = state.registrations.find((entry) => entry.id === id);
        const oldActiveId = state.session?.accountId;
        const registration = { id, clientId, subject, profile, tokens, planAcknowledged: previous?.planAcknowledged };
        const sessionToken = secret();
        await save({
          ...state,
          registrations: [...state.registrations.filter((entry) => entry.id !== id), registration],
          session: { accountId: id, digest: digest(sessionToken), expiresAt: now() + SESSION_SECONDS * 1000 },
        });
        if (oldActiveId) options.onSignOut?.(oldActiveId);
        reply.removeHeader("Set-Cookie");
        reply.header("Set-Cookie", [clearBinding, cookie(SESSION_COOKIE, sessionToken, SESSION_SECONDS)]);
        return reply.redirect(hasPlanAccess(tokens) ? "/" : "/?auth=plan-disabled");
      } catch (error) {
        const status = error instanceof ProviderError && error.kind === "invalid" ? "invalid" : "unavailable";
        return reply.redirect("/?auth=" + status);
      }
    });
  });

  app.get("/api/session", async (request, reply): Promise<SessionInfo> => {
    browserHeaders(reply);
    const active = activeRegistration(request);
    const planEnabled = hasPlanAccess(active?.tokens);
    return {
      authenticated: Boolean(active),
      account: active?.profile,
      savedAccounts: state.registrations.map(({ id, profile }) => ({ id, ...profile })),
      planEnabled,
      firstPlanUse: planEnabled && !active?.planAcknowledged,
      usageUrl: USAGE_URL,
    };
  });

  app.post("/api/session/ack", async (request, reply) => exclusive(async () => {
    browserHeaders(reply);
    const active = activeRegistration(request);
    if (!active) throw authRequired();
    if (hasPlanAccess(active.tokens) && !active.planAcknowledged) {
      await save({ ...state, registrations: replaceRegistration({ ...active, planAcknowledged: true }) });
    }
    return reply.code(204).send();
  }));

  app.post("/auth/logout", async (request, reply) => exclusive(async () => {
    browserHeaders(reply);
    discardExpiredAttempts(readCookie(request, OAUTH_COOKIE));
    reply.header("Set-Cookie", [cookie(SESSION_COOKIE, "", 0), cookie(OAUTH_COOKIE, "", 0)]);
    const active = activeRegistration(request);
    if (!active) return { revoked: true };
    await save({ ...state, session: undefined });
    options.onSignOut?.(active.id);
    const refresh = active.tokens?.refreshToken;
    const revoked = refresh ? await provider.revoke(active.clientId, refresh) : true;
    await save({ ...state, registrations: replaceRegistration({ ...active, tokens: undefined }) });
    return { revoked };
  }));

  return {
    requireAccount: (request) => exclusive(async () => {
      const active = activeRegistration(request);
      if (!active?.tokens) throw authRequired();
      let tokens = active.tokens;
      if (!hasPlanAccess(tokens)) throw planDisabled();
      const expiresSoon = tokens.expiresAt - now() <= 60_000;
      if (expiresSoon && (tokens.refreshToken || tokens.expiresAt <= now())) {
        try {
          tokens = await provider.refresh(active.clientId, tokens);
        } catch (error) {
          if (error instanceof ProviderError && error.kind === "reauthorize") {
            await save({
              ...state, session: undefined,
              registrations: replaceRegistration({ ...active, tokens: undefined }),
            });
            options.onSignOut?.(active.id);
            throw authRequired();
          }
          if (tokens.expiresAt > now()) return { id: active.id, accessToken: tokens.accessToken };
          throw new AuthError(503, "AUTH_UNAVAILABLE", "Не удалось обновить вход через ChatGPT. Попробуйте ещё раз.");
        }
        await save({ ...state, registrations: replaceRegistration({ ...active, tokens }) });
        if (!hasPlanAccess(tokens)) {
          options.onSignOut?.(active.id);
          throw planDisabled();
        }
      }
      return { id: active.id, accessToken: tokens.accessToken };
    }),
  };
}
