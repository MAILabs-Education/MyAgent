import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeStorage, shell } from "electron";
import type { SessionInfo } from "../../shared/contracts.js";
import {
  AUTHORIZE_URL, DYNAMIC_CLIENT, ProviderError, RESOURCE, SCOPE, createProvider, hasPlanAccess,
  type AccountProfile, type TokenSet,
} from "../../server/auth/provider.js";
import { openOAuthCallback } from "./loopback.js";

type Registration = {
  id: string;
  clientId: string;
  subject: string;
  profile: AccountProfile;
  tokens?: TokenSet;
};
type AccountState = { activeId?: string; registrations: Registration[] };
type SignInOptions = { enablePlan?: boolean; newAccount?: boolean };

const usageUrl = "https://chatgpt.com/settings/usage";
const opaque = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const credentialsError = () => new Error("Не удалось открыть защищённое хранилище macOS. Проверьте доступ Orbit к связке ключей.");

async function secureWrite(path: string, value: string | Buffer) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, value, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readOptional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function createDesktopAuth(dataDir: string) {
  const dir = join(dataDir, "auth");
  const hostFile = join(dir, "host-id");
  const accountFile = join(dir, "accounts.encrypted");
  const provider = createProvider(fetch, Date.now);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const savedHost = await readOptional(hostFile);
  const hostId = savedHost?.toString("utf8") ?? "urn:uuid:" + randomUUID();
  if (!savedHost) await secureWrite(hostFile, hostId);

  let state: AccountState | undefined;
  let queue = Promise.resolve();
  let activeAttempt: AbortController | undefined;

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function load(): Promise<AccountState> {
    if (state) return state;
    try {
      const sealed = await readOptional(accountFile);
      if (!sealed) {
        state = { registrations: [] };
        return state;
      }
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw credentialsError();
      const { result } = await safeStorage.decryptStringAsync(sealed);
      const parsed = JSON.parse(result) as AccountState;
      if (!Array.isArray(parsed.registrations)) throw credentialsError();
      state = parsed;
      return parsed;
    } catch {
      throw credentialsError();
    }
  }

  async function save(next: AccountState) {
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw credentialsError();
      const sealed = await safeStorage.encryptStringAsync(JSON.stringify(next));
      await secureWrite(accountFile, sealed);
      state = next;
    } catch {
      throw credentialsError();
    }
  }

  function active(saved: AccountState) {
    return saved.registrations.find((entry) => entry.id === saved.activeId);
  }

  function info(saved: AccountState): SessionInfo {
    const account = active(saved);
    return {
      authenticated: Boolean(account?.tokens),
      planEnabled: hasPlanAccess(account?.tokens),
      ...(account?.tokens ? { account: account.profile } : {}),
      usageUrl,
    };
  }

  async function signIn(options: SignInOptions = {}): Promise<SessionInfo> {
    if (activeAttempt) throw new Error("Вход в ChatGPT уже открыт в браузере.");
    const attempt = new AbortController();
    activeAttempt = attempt;
    let callback: Awaited<ReturnType<typeof openOAuthCallback>> | undefined;
    try {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw credentialsError();
      const saved = await exclusive(load);
      const returning = options.newAccount ? undefined : active(saved) ?? saved.registrations.at(-1);
      const nonce = opaque();
      const verifier = opaque();
      const csrf = opaque();
      callback = await openOAuthCallback(csrf, attempt.signal);
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({
        client_id: returning?.clientId ?? DYNAMIC_CLIENT,
        ext_agent_host_id: hostId,
        redirect_uri: callback.uri.href,
        response_type: "code",
        resource: RESOURCE,
        scope: SCOPE,
        state: csrf,
        nonce,
        code_challenge_method: "S256",
        code_challenge: digest(verifier),
      }).toString();
      if (!returning) url.searchParams.set("agent_name_hint", "Orbit");
      if (returning && options.enablePlan) url.searchParams.set("prompt", "consent");
      try {
        await shell.openExternal(url.href);
      } catch {
        throw new Error("Не удалось открыть страницу OpenAI в системном браузере.");
      }
      const result = await callback.result;
      const clientId = result.clientId ?? returning?.clientId;
      if (!clientId || !/^[\w.-]{1,256}$/u.test(clientId) || clientId === DYNAMIC_CLIENT
          || (returning && returning.clientId !== clientId)) {
        throw new Error("OpenAI вернул несовместимую регистрацию. Начните вход снова.");
      }

      return await exclusive(async () => {
        if (attempt.signal.aborted) throw new Error("Вход через ChatGPT отменён.");
        const exchanged = await provider.exchange({ code: result.code, clientId, verifier, nonce, redirectUri: callback!.uri.href });
        if (attempt.signal.aborted) throw new Error("Вход через ChatGPT отменён.");
        if (returning && exchanged.subject !== returning.subject) {
          throw new Error("В браузере выбран другой аккаунт ChatGPT.");
        }
        const id = digest(clientId + "\0" + exchanged.subject);
        const current = await load();
        const next = { activeId: id, registrations: [...current.registrations.filter((entry) => entry.id !== id), { id, clientId, ...exchanged }] };
        await save(next);
        return info(next);
      });
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new Error(error.kind === "invalid"
          ? "OpenAI не подтвердил данные входа. Начните вход заново."
          : "Сервис входа OpenAI недоступен. Попробуйте ещё раз.");
      }
      throw error;
    } finally {
      callback?.close();
      activeAttempt = undefined;
    }
  }

  return {
    session: () => exclusive(async () => info(await load())),
    identity: () => exclusive(async () => {
      const account = active(await load());
      return account?.tokens ? account.id : null;
    }),
    signIn,
    signOut() {
      activeAttempt?.abort();
      return exclusive(async () => {
        const saved = await load();
        const account = active(saved);
        if (!account?.tokens) return { revoked: true };
        await save({ registrations: saved.registrations.map((entry) =>
          entry.id === account.id ? { ...entry, tokens: undefined } : entry) });
        const revoked = account.tokens.refreshToken ? await provider.revoke(account.clientId, account.tokens.refreshToken) : true;
        return { revoked };
      });
    },
    accessToken: () => exclusive(async () => {
      const saved = await load();
      const account = active(saved);
      if (!account?.tokens || !hasPlanAccess(account.tokens)) {
        throw new Error("Подключите план ChatGPT, чтобы запросить список моделей.");
      }
      const tokens = account.tokens;
      if (tokens.expiresAt > Date.now() + 60_000 || (!tokens.refreshToken && tokens.expiresAt > Date.now())) {
        return tokens.accessToken;
      }
      try {
        const renewed = await provider.refresh(account.clientId, tokens);
        await save({ ...saved, registrations: saved.registrations.map((entry) =>
          entry.id === account.id ? { ...entry, tokens: renewed } : entry) });
        if (hasPlanAccess(renewed)) return renewed.accessToken;
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        if (error.kind !== "reauthorize") {
          if (tokens.expiresAt > Date.now()) return tokens.accessToken;
          throw new Error("Не удалось обновить вход через ChatGPT. Попробуйте позже.");
        }
        await save({ registrations: saved.registrations.map((entry) =>
          entry.id === account.id ? { ...entry, tokens: undefined } : entry) });
      }
      throw new Error("Подключите план ChatGPT снова.");
    }),
    close() { activeAttempt?.abort(); },
  };
}
