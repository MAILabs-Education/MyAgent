import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { McpConfig, McpCredential } from "../../shared/desktop.js";
import { isMcpCredentialEndpoint } from "../../shared/mcp-auth.js";
import type { SecureStorage } from "./mcp-credentials.js";
import type { McpOAuthSession } from "./mcp-oauth.js";

const markerSchema = z.string().regex(/^oauth:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
const urlSchema = z.string().max(2048).url();
const sessionSchema = z.strictObject({
  issuer: urlSchema,
  tokenEndpoint: urlSchema,
  resource: urlSchema,
  clientId: z.string().min(1).max(2048),
  accessToken: z.string().max(8192).regex(/^[A-Za-z0-9._~+\/-]+=*$/u),
  refreshToken: z.string().min(1).max(8192).optional(),
  expiresAt: z.number().int().nonnegative().optional(),
});
const recordSchema = z.strictObject({
  version: z.literal(1),
  owner: z.string().min(1),
  server: z.string().min(1),
  marker: markerSchema,
  session: sessionSchema,
});
type RecordState = z.infer<typeof recordSchema>;
type Refresh = (session: McpOAuthSession, signal: AbortSignal) => Promise<McpOAuthSession>;

const reconnectError = () => new Error("Подключите MCP через OAuth заново.");

export function isMcpOAuthMarker(value: string) {
  return markerSchema.safeParse(value).success;
}

function sessionFor(config: McpConfig, input: unknown): McpOAuthSession {
  if (!config.enabled || config.transport.type !== "http") throw reconnectError();
  const session = sessionSchema.parse(input);
  const resource = new URL(config.transport.url);
  const issuer = new URL(session.issuer);
  const token = new URL(session.tokenEndpoint);
  if (new URL(session.resource).href !== resource.href ||
    ![resource, issuer, token].every(isMcpCredentialEndpoint) ||
    [issuer, token].some(url => url.protocol !== "https:" && url.origin !== resource.origin)) {
    throw reconnectError();
  }
  return session;
}

export function createMcpOAuthVault(directory: string, storage: SecureStorage, refresh: Refresh, now = Date.now) {
  const jobs = new Map<string, Promise<void>>();

  function file(owner: string, marker: string) {
    if (!isMcpOAuthMarker(marker)) throw reconnectError();
    const key = createHash("sha256").update(JSON.stringify([owner, marker])).digest("hex");
    return join(directory, key + ".encrypted");
  }

  function exclusive<T>(path: string, operation: () => Promise<T>) {
    const next = (jobs.get(path) ?? Promise.resolve()).then(operation);
    const done = next.then(() => undefined, () => undefined);
    jobs.set(path, done);
    void done.then(() => { if (jobs.get(path) === done) jobs.delete(path); });
    return next;
  }

  async function write(path: string, record: RecordState) {
    const sealed = await storage.encryptStringAsync(JSON.stringify(record));
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path + "." + randomUUID();
    try {
      await writeFile(temporary, sealed, { flag: "wx", mode: 0o600 });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  return {
    async stash(owner: string, config: McpConfig, input: McpOAuthSession): Promise<string> {
      try {
        const session = sessionFor(config, input);
        const marker = `oauth:${randomUUID()}`;
        if (!await storage.isAsyncEncryptionAvailable()) throw reconnectError();
        await write(file(owner, marker), { version: 1, owner, server: config.id, marker, session });
        return marker;
      } catch {
        throw new Error("Не удалось сохранить OAuth-подключение MCP.");
      }
    },

    async access(owner: string, config: McpConfig, marker: string, signal?: AbortSignal): Promise<Extract<McpCredential, { type: "bearer" }>> {
      const path = file(owner, marker);
      return exclusive(path, async () => {
        try {
          signal?.throwIfAborted();
          const sealed = await readFile(path);
          if (sealed.length > 65_536 || !await storage.isAsyncEncryptionAvailable()) throw reconnectError();
          const { result } = await storage.decryptStringAsync(sealed);
          const record = recordSchema.parse(JSON.parse(result));
          if (record.owner !== owner || record.marker !== marker || record.server !== config.id) throw reconnectError();
          let session = sessionFor(config, record.session);
          if (session.refreshToken && session.expiresAt !== undefined && session.expiresAt <= now() + 30_000) {
            const deadline = AbortSignal.timeout(15_000);
            const before = session;
            session = sessionFor(config, await refresh(session, signal ? AbortSignal.any([signal, deadline]) : deadline));
            if (session.issuer !== before.issuer || session.tokenEndpoint !== before.tokenEndpoint ||
              session.clientId !== before.clientId || session.resource !== before.resource) throw reconnectError();
            await write(path, { ...record, session });
          }
          signal?.throwIfAborted();
          if (session.expiresAt !== undefined && session.expiresAt <= now()) throw reconnectError();
          return { type: "bearer", token: session.accessToken };
        } catch { throw reconnectError(); }
      });
    },

    async remove(owner: string, marker: string) {
      const path = file(owner, marker);
      return exclusive(path, () => rm(path, { force: true }));
    },
  };
}
