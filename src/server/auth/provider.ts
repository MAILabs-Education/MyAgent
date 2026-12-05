import { setTimeout as delay } from "node:timers/promises";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

const ISSUER = "https://auth.openai.com";
const DISCOVERY_URL = ISSUER + "/.well-known/openid-configuration";
const TOKEN_URL = ISSUER + "/api/accounts/oauth/token";
export const AUTHORIZE_URL = ISSUER + "/api/accounts/authorize";
export const RESOURCE = "https://api.openai.com/v1";
export const DYNAMIC_CLIENT = "dynamic_agent_client";
export const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

const unusableRefreshCodes = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused",
]);

export class ProviderError extends Error {
  constructor(readonly kind: "invalid" | "unavailable" | "reauthorize") {
    super(kind);
  }
}

export type AccountProfile = { email?: string; name?: string };
export type TokenSet = {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
  scope: string;
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function providerUrl(value: unknown): URL {
  const url = new URL(readString(value) ?? "");
  if (url.origin !== ISSUER || url.username || url.password || url.search || url.hash) {
    throw new ProviderError("unavailable");
  }
  return url;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json().catch(() => undefined);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function hasPlanAccess(tokens: TokenSet | undefined): boolean {
  const scopes = tokens?.scope.split(/\s+/) ?? [];
  return scopes.includes("chatgpt.tokens.use.direct") && scopes.includes("resource.invoke");
}

export function createProvider(fetcher: typeof fetch, now: () => number) {
  async function request(url: URL | string, init?: RequestInit): Promise<Response> {
    try {
      return await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(8_000) });
    } catch {
      throw new ProviderError("unavailable");
    }
  }

  async function getDiscovery() {
    const response = await request(DISCOVERY_URL);
    if (!response.ok) throw new ProviderError("unavailable");
    const discovery = await readJson(response);
    if (discovery.issuer !== ISSUER) throw new ProviderError("unavailable");
    return {
      keys: createRemoteJWKSet(providerUrl(discovery.jwks_uri), {
        [customFetch]: fetcher,
        timeoutDuration: 8_000,
      }),
      revokeUrl: providerUrl(discovery.revocation_endpoint),
    };
  }

  let discovery: ReturnType<typeof getDiscovery> | undefined;
  function getIdentityConfig() {
    discovery ??= getDiscovery().catch(() => {
      discovery = undefined;
      throw new ProviderError("unavailable");
    });
    return discovery;
  }

  async function issueTokens(params: Record<string, string>, previous?: TokenSet): Promise<TokenSet> {
    const response = await request(TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({ ...params, resource: RESOURCE }),
    });
    const data = await readJson(response);
    if (!response.ok) {
      if (previous && response.status < 500 && unusableRefreshCodes.has(readString(data.error) ?? "")) {
        throw new ProviderError("reauthorize");
      }
      throw new ProviderError(response.status >= 500 || response.status === 429 || previous ? "unavailable" : "invalid");
    }
    const accessToken = readString(data.access_token);
    const seconds = data.expires_in;
    if (!accessToken || (data.token_type !== undefined && readString(data.token_type)?.toLowerCase() !== "bearer")
      || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      throw new ProviderError("unavailable");
    }
    return {
      accessToken,
      idToken: previous ? previous.idToken : readString(data.id_token),
      refreshToken: readString(data.refresh_token) ?? previous?.refreshToken,
      expiresAt: now() + seconds * 1000,
      scope: typeof data.scope === "string" ? data.scope : previous?.scope ?? "",
    };
  }

  return {
    async exchange(params: { code: string; clientId: string; verifier: string; redirectUri: string; nonce: string }) {
      const { keys } = await getIdentityConfig();
      const tokens = await issueTokens({
        grant_type: "authorization_code",
        code: params.code,
        client_id: params.clientId,
        code_verifier: params.verifier,
        redirect_uri: params.redirectUri,
      });
      if (!tokens.idToken) throw new ProviderError("invalid");
      try {
        const { payload } = await jwtVerify(tokens.idToken, keys, {
          issuer: ISSUER,
          audience: params.clientId,
          algorithms: ["RS256"],
          requiredClaims: ["sub", "exp", "nonce"],
          currentDate: new Date(now()),
        });
        const subject = readString(payload.sub);
        const requiresAuthorizedParty = (Array.isArray(payload.aud) && payload.aud.length > 1) || payload.azp !== undefined;
        if (!subject || payload.nonce !== params.nonce
          || (requiresAuthorizedParty && payload.azp !== params.clientId)) {
          throw new ProviderError("invalid");
        }
        return {
          subject,
          profile: { email: readString(payload.email), name: readString(payload.name) } satisfies AccountProfile,
          tokens,
        };
      } catch {
        throw new ProviderError("invalid");
      }
    },

    refresh(clientId: string, previous: TokenSet) {
      if (!previous.refreshToken) throw new ProviderError("reauthorize");
      return issueTokens({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: previous.refreshToken,
      }, previous);
    },

    async revoke(clientId: string, refreshToken: string): Promise<boolean> {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { revokeUrl } = await getIdentityConfig();
          const response = await request(revokeUrl, {
            method: "POST",
            body: new URLSearchParams({
              token: refreshToken,
              token_type_hint: "refresh_token",
              client_id: clientId,
            }),
          });
          if (response.status < 500) return response.status === 200;
        } catch {
          // A transient failure gets one retry while the refresh token is still available.
        }
        if (attempt === 0) await delay(150);
      }
      return false;
    },
  };
}
