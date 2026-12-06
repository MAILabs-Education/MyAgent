import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type AddressInfo } from "node:net";
import { checkServerIdentity } from "node:tls";
import {
  discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata, exchangeAuthorization,
  extractWWWAuthenticateParams, refreshAuthorization, registerClient, startAuthorization,
  type OAuthTokens,
} from "@modelcontextprotocol/client";

export type McpOAuthSession = {
  issuer: string;
  tokenEndpoint: string;
  resource: string;
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
};

type AuthorizationInput = {
  url: string;
  clientId?: string;
  signal: AbortSignal;
  openExternal: (url: URL) => Promise<void>;
};

class McpOAuthError extends Error {}

const MAX_RESPONSE_BYTES = 96 * 1024;
const PROTOCOL_VERSION = "2025-11-25";
const cancelled = () => new McpOAuthError("Вход в MCP отменён или время ожидания истекло.");
const unavailable = () => new McpOAuthError("Не удалось подтвердить OAuth для MCP. Проверьте адрес сервера и параметры доступа.");
const unsafeEndpoint = () => new McpOAuthError("OAuth MCP требует общедоступный HTTPS или явно настроенный локальный loopback.");

const nonPublic = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) nonPublic.addSubnet(address, bits, "ipv4");
for (const [address, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  nonPublic.addSubnet(address, bits, "ipv6");
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string, family: number) {
  if (family === 4) return !nonPublic.check(address, "ipv4");
  return family === 6 && globalIPv6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}

const loopback = new Map([["127.0.0.1", "127.0.0.1"], ["localhost", "127.0.0.1"], ["[::1]", "::1"]]);

function endpoint(value: string | URL, resource?: URL): URL {
  const raw = String(value);
  const url = raw.length <= 2048 ? URL.parse(raw) : null;
  if (!url || url.username || url.password || raw.includes("#")) throw unsafeEndpoint();
  if (url.protocol === "http:" && loopback.has(url.hostname) && (!resource || url.origin === resource.origin)) return url;
  if (url.protocol !== "https:" || loopback.has(url.hostname)) throw unsafeEndpoint();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family && !publicAddress(host, family)) throw unsafeEndpoint();
  if (!family && (!host.includes(".") || /\.(?:local|localhost)\.?$/i.test(host))) throw unsafeEndpoint();
  return url;
}

async function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  if (signal.aborted) { void work.catch(() => undefined); throw cancelled(); }
  const aborted = Promise.withResolvers<never>();
  const stop = () => aborted.reject(cancelled());
  signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([work, aborted.promise]); }
  finally { signal.removeEventListener("abort", stop); }
}

async function addressFor(url: URL, signal: AbortSignal) {
  if (url.protocol === "http:") return loopback.get(url.hostname)!;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) return hostname;
  const addresses = await untilAborted(signal, lookup(hostname, { all: true }));
  if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) throw unsafeEndpoint();
  return addresses[0].address;
}

function directFetch(resource: URL, signal: AbortSignal, includeBody = true) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = endpoint(input, resource);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(9000), ...(init?.signal ? [init.signal] : [])]);
    const address = await addressFor(url, limit);
    if (limit.aborted) throw cancelled();
    const body = init?.body == null ? undefined
      : typeof init.body === "string" || init.body instanceof URLSearchParams ? init.body.toString() : undefined;
    if (init?.body != null && body === undefined) throw unavailable();
    const headers = new Headers(init?.headers);
    headers.set("Host", url.host);
    headers.set("Accept-Encoding", "identity");
    if (body !== undefined) headers.set("Content-Length", String(Buffer.byteLength(body)));
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    // Dial the checked address directly. The original origin is still used for HTTP Host and TLS validation.
    return new Promise((resolve, reject) => {
      const request = send({
        hostname: address, port: url.port || undefined, path: url.pathname + url.search, method: init?.method ?? "GET",
        headers: Object.fromEntries(headers), agent: false, signal: limit, maxHeaderSize: 16_384,
        ...(url.protocol === "https:" ? {
          servername: isIP(hostname) ? undefined : hostname,
          checkServerIdentity: (_server, certificate) => checkServerIdentity(hostname, certificate),
        } : {}),
      }, (incoming) => {
        const status = incoming.statusCode ?? 0;
        incoming.on("error", reject);
        if (status < 200 || status >= 600 || (status >= 300 && status < 400)) {
          incoming.destroy();
          reject(unavailable());
          return;
        }
        const responseHeaders = new Headers();
        try {
          for (const [key, header] of Object.entries(incoming.headers)) {
            if (header !== undefined) responseHeaders.set(key, Array.isArray(header) ? header.join(", ") : header);
          }
        } catch { incoming.destroy(); reject(unavailable()); return; }
        if (!includeBody) {
          resolve(new Response(null, { status, headers: responseHeaders }));
          incoming.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        incoming.on("data", (part: Buffer) => {
          length += part.length;
          if (length > MAX_RESPONSE_BYTES) {
            incoming.destroy();
            reject(unavailable());
          } else chunks.push(part);
        });
        incoming.on("end", () => {
          try { resolve(new Response(length ? Buffer.concat(chunks).toString("utf8") : null, { status, headers: responseHeaders })); }
          catch { reject(unavailable()); }
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  };
}

async function discoverResource(resource: URL, signal: AbortSignal) {
  const challenge = await directFetch(resource, signal, false)(resource, { headers: { Accept: "application/json, text/event-stream" } });
  const { resourceMetadataUrl, scope: challengedScope } = extractWWWAuthenticateParams(challenge);
  const metadata = await discoverOAuthProtectedResourceMetadata(resource, {
    protocolVersion: PROTOCOL_VERSION, resourceMetadataUrl,
  }, directFetch(resource, signal));
  if (endpoint(metadata.resource, resource).href !== resource.href || !metadata.authorization_servers?.length) throw unavailable();
  return { issuers: metadata.authorization_servers, scope: challengedScope || metadata.scopes_supported?.join(" ") };
}

async function discoverIssuer(issuer: string, resource: URL, signal: AbortSignal) {
  endpoint(issuer, resource);
  const metadata = await discoverAuthorizationServerMetadata(issuer, {
    protocolVersion: PROTOCOL_VERSION, fetchFn: directFetch(resource, signal),
  });
  if (!metadata?.code_challenge_methods_supported?.includes("S256") ||
      !metadata.response_types_supported.includes("code") ||
      (metadata.token_endpoint_auth_methods_supported && !metadata.token_endpoint_auth_methods_supported.includes("none"))) throw unavailable();
  endpoint(metadata.authorization_endpoint, resource);
  const tokenEndpoint = endpoint(metadata.token_endpoint, resource);
  return { metadata, tokenEndpoint };
}

type AuthorizationResult = { code: string; iss?: string };

async function callbackFor(state: string, signal: AbortSignal) {
  if (signal.aborted) throw cancelled();
  const result = Promise.withResolvers<AuthorizationResult>();
  void result.promise.catch(() => undefined);
  const expected = Buffer.from(state);
  let uri: URL | undefined;
  let closed = false;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000 }, (request, reply) => {
    const target = request.url;
    if (!uri || closed || request.method !== "GET" || request.headers.host !== uri.host ||
        !target?.startsWith("/") || target.startsWith("//") || target.length > 12_288) {
      reply.writeHead(400).end();
      return;
    }
    const url = URL.parse(target, uri);
    if (!url || url.origin !== uri.origin || url.pathname !== uri.pathname || url.hash) {
      reply.writeHead(404).end();
      return;
    }
    const states = url.searchParams.getAll("state");
    const actual = Buffer.from(states[0] ?? "");
    if (states.length !== 1 || actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
      reply.writeHead(400).end();
      return;
    }
    reply.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", Connection: "close",
    }).end("Вернитесь в Orbit. Результат авторизации появится в приложении.");
    const errors = url.searchParams.getAll("error");
    const codes = url.searchParams.getAll("code");
    const issuers = url.searchParams.getAll("iss");
    if (errors.length === 1 && errors[0] === "access_denied" && !codes.length) {
      finish(new McpOAuthError("Пользователь не предоставил доступ к MCP."));
    } else if (errors.length || codes.length !== 1 || !codes[0] || codes[0].length > 4096 || issuers.length > 1 || issuers[0] === "") {
      finish(unavailable());
    } else finish({ code: codes[0], iss: issuers[0] });
  });

  function finish(outcome: AuthorizationResult | Error) {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", stop);
    server.close();
    if (outcome instanceof Error) result.reject(outcome);
    else result.resolve(outcome);
  }
  function stop() {
    if (closed) return;
    finish(cancelled());
    server.closeAllConnections();
  }

  try {
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); ready(); });
    });
  } catch { stop(); throw unavailable(); }
  uri = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/mcp/callback`);
  server.on("error", () => finish(unavailable()));
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  return { uri, result: result.promise, close: stop };
}

function clientIdentifier(value: string) {
  if (!value || value.length > 1024 || /[\s\u0000-\u001f\u007f]/u.test(value)) throw unavailable();
  return value;
}

function received(tokens: OAuthTokens) {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = tokens;
  if (tokens.token_type.toLowerCase() !== "bearer" || !accessToken || accessToken.length > 4096 ||
      !/^[A-Za-z0-9._~+\/-]+=*$/u.test(accessToken) || (refreshToken !== undefined &&
        (!refreshToken || refreshToken.length > 8192 || /[\u0000-\u001f\u007f]/u.test(refreshToken))) ||
      (expiresIn !== undefined && (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > 315_360_000))) throw unavailable();
  return { accessToken, refreshToken, expiresAt: expiresIn === undefined ? undefined : Date.now() + expiresIn * 1000 };
}

export async function authorizeMcpOAuth(input: AuthorizationInput): Promise<McpOAuthSession> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(5 * 60_000)]);
  let callback: Awaited<ReturnType<typeof callbackFor>> | undefined;
  try {
    if (signal.aborted) throw cancelled();
    const resource = endpoint(input.url);
    const { issuers, scope } = await discoverResource(resource, signal);
    const issuer = issuers[0];
    const { metadata, tokenEndpoint } = await discoverIssuer(issuer, resource, signal);
    const fetchFn = directFetch(resource, signal);
    const state = randomBytes(32).toString("base64url");
    callback = await callbackFor(state, signal);
    let clientId = input.clientId === undefined ? undefined : clientIdentifier(input.clientId);
    if (!clientId) {
      if (!metadata.registration_endpoint) throw new McpOAuthError("MCP-сервер требует зарегистрированный публичный идентификатор клиента OAuth.");
      endpoint(metadata.registration_endpoint, resource);
      const registration = await registerClient(issuer, {
        metadata, fetchFn, clientMetadata: {
          client_name: "Orbit", redirect_uris: [callback.uri.href], token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], application_type: "native",
        },
      });
      if (registration.client_secret || registration.token_endpoint_auth_method && registration.token_endpoint_auth_method !== "none") throw unavailable();
      clientId = clientIdentifier(registration.client_id);
    }
    const clientInformation = { client_id: clientId };
    const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
      metadata, clientInformation, state, scope, redirectUrl: callback.uri, resource,
    });
    await addressFor(endpoint(authorizationUrl, resource), signal);
    if (signal.aborted) throw cancelled();
    await untilAborted(signal, input.openExternal(authorizationUrl));
    const { code, iss } = await callback.result;
    const tokens = await exchangeAuthorization(issuer, {
      metadata, clientInformation, codeVerifier, authorizationCode: code, iss, redirectUri: callback.uri, resource, fetchFn,
    });
    return { issuer: metadata.issuer, tokenEndpoint: tokenEndpoint.href, resource: resource.href, clientId, ...received(tokens) };
  } catch (error) {
    if (signal.aborted) throw cancelled();
    throw error instanceof McpOAuthError ? error : unavailable();
  } finally { callback?.close(); }
}

export async function refreshMcpOAuth(session: McpOAuthSession, inputSignal: AbortSignal): Promise<McpOAuthSession> {
  const signal = AbortSignal.any([inputSignal, AbortSignal.timeout(25_000)]);
  try {
    if (signal.aborted) throw cancelled();
    if (!session.refreshToken || session.refreshToken.length > 8192 || /[\u0000-\u001f\u007f]/u.test(session.refreshToken)) throw unavailable();
    const resource = endpoint(session.resource);
    const issuer = endpoint(session.issuer, resource);
    const { issuers } = await discoverResource(resource, signal);
    if (!issuers.some((candidate) => URL.parse(candidate)?.href === issuer.href)) throw unavailable();
    const { metadata, tokenEndpoint } = await discoverIssuer(session.issuer, resource, signal);
    if (metadata.issuer !== session.issuer || tokenEndpoint.href !== session.tokenEndpoint) throw unavailable();
    const tokens = await refreshAuthorization(session.issuer, {
      metadata, clientInformation: { client_id: clientIdentifier(session.clientId) }, refreshToken: session.refreshToken,
      resource, fetchFn: directFetch(resource, signal),
    });
    return { ...session, ...received(tokens) };
  } catch (error) {
    if (signal.aborted) throw cancelled();
    throw error instanceof McpOAuthError ? error : unavailable();
  }
}
