import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { Client, InsufficientScopeError, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import type { McpConfig, McpCredential, McpInfo } from "../../shared/desktop.js";
import type { OrbitExternalTool } from "../../shared/extensions.js";
import { isMcpCredentialEndpoint, mcpBearerMaxLength } from "../../shared/mcp-auth.js";
import type { SealedMcpCredential } from "../auth/mcp-credentials.js";

export type SavedMcp = McpConfig & { granted: string[]; credential?: SealedMcpCredential; connectionRevision?: string };
export type OpenMcpCredential = (config: McpConfig, sealed: string) => Promise<McpCredential>;
type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type CurrentConfig = () => Promise<SavedMcp | undefined>;
type Connected = { config: SavedMcp; client: Client; ready: Promise<void>; disconnect: AbortController; secretForms: string[] };

const MAX_OAUTH_SECRET_FORMS = 32;

class CredentialUnavailableError extends Error {}

export const mcpConfig = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  transport: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("stdio"),
      command: z.string().trim().min(1).max(1024).refine((value) => !/[\u0000-\u001f]/u.test(value)),
      args: z.array(z.string().max(4096).refine((value) => !value.includes("\0"))).max(32),
    }),
    z.strictObject({
      type: z.literal("http"),
      url: z.string().trim().max(2048).refine((value) => {
        const url = URL.parse(value);
        return Boolean(url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash);
      }),
    }),
  ]),
});

export function connectionKey(config: McpConfig) {
  return JSON.stringify(config.transport);
}

export function publicMcpConfig({ id, name, enabled, transport }: McpConfig): McpConfig {
  return { id, name, enabled, transport: structuredClone(transport) };
}

export function isMcpOAuthMarker(value: string) {
  return /^oauth:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);
}

function approvedName(serverId: string, remoteName: string) {
  const suffix = createHash("sha256").update(serverId + "\0" + remoteName).digest("hex").slice(0, 12);
  return `mcp_${suffix}_${remoteName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 47)}`;
}

function failure(config: McpConfig): string {
  return config.transport.type === "stdio"
    ? "Нет соединения с MCP. Проверьте путь к исполняемому файлу и аргументы."
    : "Нет соединения с MCP. Проверьте URL и доступ к серверу.";
}

function listable(tool: McpTool, secretForms: string[]) {
  const schema = JSON.stringify(tool.inputSchema);
  if (!tool.name.length || tool.name.length > 128 || schema.length > 16_000) return false;
  const metadata = JSON.stringify([tool.name, tool.description]);
  return !secretForms.some(form => metadata.includes(form) || schema.includes(form));
}

export function isPortfolioSource(tool: McpTool) {
  return tool.annotations?.readOnlyHint === true && !tool.inputSchema.required?.length;
}

function sanitizedJson(value: unknown, secretForms: string[]) {
  let text = JSON.stringify(value);
  for (const form of secretForms) text = text.replaceAll(form, "[скрыто]");
  return text;
}

function jsonStringContents(value: string) {
  return JSON.stringify(value).slice(1, -1);
}

function escapedSecretForms(value?: string) {
  if (!value) return [];
  // MCP text can contain JSON of its own. Match the outer escape and up to two nested string escapes.
  const outer = jsonStringContents(value);
  const nested = jsonStringContents(outer);
  return [...new Set([jsonStringContents(nested), nested, outer])];
}

function isAuthenticationError(error: unknown) {
  return error instanceof UnauthorizedError || error instanceof InsufficientScopeError ||
    (error instanceof SdkHttpError && (error.status === 401 || error.status === 403));
}

function matchesConnection(left: SavedMcp, right: SavedMcp) {
  return left.connectionRevision === right.connectionRevision && connectionKey(left) === connectionKey(right);
}

export function createMcpConnections(openCredential?: OpenMcpCredential) {
  const sessions = new Map<string, Connected>();
  let enabled = new Map<string, SavedMcp>();
  let closed = false;

  async function release(id: string, connection = sessions.get(id)) {
    if (!connection) return;
    if (sessions.get(id) === connection) sessions.delete(id);
    connection.disconnect.abort();
    await connection.client.close().catch(() => undefined);
  }

  async function configure(servers: SavedMcp[]) {
    enabled = new Map(servers.filter(server => server.enabled).map(server => [server.id, server]));
    await Promise.all([...sessions].map(([id, connection]) => {
      const current = enabled.get(id);
      if (!current || !matchesConnection(current, connection.config)) return release(id, connection);
    }));
  }

  async function loadCredential(config: SavedMcp) {
    if (!config.credential) return;
    try {
      if (!openCredential) throw new CredentialUnavailableError();
      const { info, sealed } = config.credential;
      const { transport } = config;
      if (transport.type === "http" && !isMcpCredentialEndpoint(new URL(transport.url))) throw new CredentialUnavailableError();
      if (info.type === "oauth" && !isMcpOAuthMarker(sealed)) throw new CredentialUnavailableError();
      const credential = await openCredential(publicMcpConfig(config), sealed);
      if (credential.type === "bearer" && transport.type === "http" && (info.type === "bearer" || info.type === "oauth") &&
        credential.token.length <= mcpBearerMaxLength && /^[A-Za-z0-9._~+\/-]+=*$/u.test(credential.token)) return credential;
      if (credential.type === "env" && info.type === "env" && credential.name === info.name &&
        credential.value && transport.type === "stdio") return credential;
    } catch {
      throw new CredentialUnavailableError();
    }
    throw new CredentialUnavailableError();
  }

  function connectionFor(config: SavedMcp) {
    if (closed) throw new Error("Подключения MCP закрыты.");
    const current = enabled.get(config.id);
    if (!current || !matchesConnection(current, config)) throw new Error("Подключение MCP изменилось.");
    const prior = sessions.get(config.id);
    if (prior) return prior;
    const client = new Client(
      { name: "Orbit", version: "1.0.0" },
      { versionNegotiation: { mode: config.transport.type === "http" ? "auto" : "legacy" } },
    );
    const disconnect = new AbortController();
    const oauth = config.credential?.info.type === "oauth";
    const ready = Promise.resolve().then(async () => {
      const credential = oauth ? undefined : await loadCredential(config);
      disconnect.signal.throwIfAborted();
      connection.secretForms = escapedSecretForms(credential?.type === "bearer" ? credential.token : credential?.value);
      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if (config.transport.type === "stdio") {
        const inherited = getDefaultEnvironment();
        const path = [inherited.PATH, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].filter(Boolean).join(":");
        const env: Record<string, string> = { ...inherited, PATH: path };
        if (credential?.type === "env") env[credential.name] = credential.value;
        transport = new StdioClientTransport({
          command: config.transport.command,
          args: config.transport.args,
          cwd: homedir(),
          env,
          stderr: "ignore",
          maxBufferSize: 1_000_000,
        });
      } else {
        const endpoint = new URL(config.transport.url);
        const bearer = credential?.type === "bearer" ? credential.token : undefined;
        transport = new StreamableHTTPClientTransport(endpoint, bearer || oauth ? {
          authProvider: bearer ? { token: async () => bearer } : undefined,
          redirectPolicy: "follow",
          fetch: async (url, init) => {
            if (new URL(url).href !== endpoint.href) throw new Error("Запрос вышел за пределы настроенного MCP URL.");
            const signal = init?.signal ? AbortSignal.any([init.signal, disconnect.signal]) : disconnect.signal;
            const headers = new Headers(init?.headers);
            if (oauth) {
              signal.throwIfAborted();
              try {
                const fresh = await loadCredential(config);
                if (fresh?.type !== "bearer") throw new CredentialUnavailableError();
                signal.throwIfAborted();
                headers.set("Authorization", "Bearer " + fresh.token);
                connection.secretForms = [...new Set([...escapedSecretForms(fresh.token), ...connection.secretForms])]
                  .slice(0, MAX_OAUTH_SECRET_FORMS);
              } catch {
                signal.throwIfAborted();
                // A missing vault credential takes the same reconnect path as a server challenge.
                return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
              }
            }
            return fetch(endpoint, { ...init, headers, signal, redirect: "error" });
          },
        } : undefined);
      }
      return client.connect(transport, { timeout: 5000 });
    });
    const connection: Connected = { config, client, ready, disconnect, secretForms: [] };
    sessions.set(config.id, connection);
    client.onclose = () => {
      if (sessions.get(config.id) === connection) sessions.delete(config.id);
    };
    return connection;
  }

  async function inspect(config: SavedMcp, signal?: AbortSignal): Promise<{ info: McpInfo; raw: McpTool[] }> {
    const { granted, credential } = config;
    const info: McpInfo = { ...publicMcpConfig(config), connected: false, tools: [] };
    if (credential?.info.type === "bearer") info.credential = { type: "bearer" };
    if (credential?.info.type === "env") info.credential = { type: "env", name: credential.info.name };
    if (credential?.info.type === "oauth") info.credential = { type: "oauth" };
    if (!config.enabled) return { info, raw: [] };
    signal?.throwIfAborted();
    let connection: Connected | undefined;
    try {
      connection = connectionFor(config);
      await connection.ready;
      signal?.throwIfAborted();
      const { tools } = await connection.client.listTools(undefined, { signal, timeout: 5000, cacheMode: "refresh" });
      const { secretForms } = connection;
      const raw = tools.filter(tool => listable(tool, secretForms));
      return {
        info: {
          ...info,
          connected: true,
          tools: raw.map(tool => ({
            name: tool.name, description: tool.description?.slice(0, 512), enabled: granted.includes(tool.name),
            ...(isPortfolioSource(tool) ? { readOnly: true as const } : {}),
          })),
        },
        raw,
      };
    } catch (error) {
      signal?.throwIfAborted();
      if (connection) await release(config.id, connection);
      if (error instanceof CredentialUnavailableError) {
        return { info: { ...info, error: "Не удалось прочитать данные доступа MCP. Введите их заново." }, raw: [] };
      }
      if (isAuthenticationError(error)) {
        return { info: { ...info, errorCode: "auth_required", error: "Сервер MCP требует действующие данные доступа." }, raw: [] };
      }
      return { info: { ...info, error: failure(config) }, raw: [] };
    }
  }

  async function invokeTool(config: SavedMcp, tool: McpTool, getConfig: CurrentConfig,
    args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const allowed = (state: SavedMcp | undefined): state is SavedMcp =>
      Boolean(state?.enabled && state.granted.includes(tool.name) && matchesConnection(config, state));
    const current = await getConfig();
    if (!allowed(current)) throw new Error("Доступ к инструменту MCP выключен.");
    const connection = connectionFor(current);
    try {
      await connection.ready;
    } catch {
      await release(current.id, connection);
      signal.throwIfAborted();
      throw new Error(`Инструмент MCP «${tool.name}» не ответил или отклонил запрос.`);
    }
    if (!allowed(await getConfig()) || sessions.get(current.id) !== connection) {
      throw new Error("Доступ к инструменту MCP выключен.");
    }
    let raw;
    try {
      raw = await connection.client.callTool({ name: tool.name, arguments: args }, { signal, timeout: 40_000 });
    } catch (error) {
      signal.throwIfAborted();
      if (isAuthenticationError(error)) throw new Error("Сервер MCP требует действующие данные доступа.");
      throw new Error(`Инструмент MCP «${tool.name}» не ответил или отклонил запрос.`);
    }
    if (!allowed(await getConfig()) || sessions.get(current.id) !== connection) {
      throw new Error("Доступ к инструменту MCP выключен.");
    }
    signal.throwIfAborted();
    return { current, raw, secretForms: connection.secretForms };
  }

  return {
    configure, inspect,
    allowedTool(config: SavedMcp, tool: McpTool, getConfig: CurrentConfig): OrbitExternalTool {
      return {
        name: approvedName(config.id, tool.name),
        description: `MCP ${config.name}: ${tool.description?.slice(0, 512) || tool.name}`,
        schema: tool.inputSchema,
        async execute(args, signal) {
          const { current, raw, secretForms } = await invokeTool(config, tool, getConfig, args, signal);
          const text = sanitizedJson({ structuredContent: raw.structuredContent, content: raw.content }, secretForms);
          if (raw.isError) throw new Error(`Инструмент MCP «${tool.name}» вернул ошибку: ${text.slice(0, 1000)}`);
          return JSON.stringify({
            server: current.name, tool: tool.name, status: "success", output: text.slice(0, 6000), truncated: text.length > 6000,
          });
        },
      };
    },
    async readPortfolio(config: SavedMcp, tool: McpTool, getConfig: CurrentConfig, signal: AbortSignal): Promise<unknown> {
      if (!isPortfolioSource(tool)) throw new Error("Выберите инструмент MCP для чтения без аргументов.");
      const { raw, secretForms } = await invokeTool(config, tool, getConfig, {}, signal);
      if (raw.isError) throw new Error("Источник MCP вернул ошибку.");
      const text = raw.structuredContent !== undefined ? sanitizedJson(raw.structuredContent, secretForms)
        : raw.content.length === 1 && raw.content[0].type === "text"
          ? JSON.parse(sanitizedJson(raw.content[0].text, secretForms)) as string : "";
      if (Buffer.byteLength(text) > 64 * 1024) throw new Error("Снимок MCP превышает 64 КиБ.");
      try { return JSON.parse(text) as unknown; }
      catch { throw new Error("Источник MCP должен вернуть снимок портфеля в JSON."); }
    },
    async close() {
      closed = true;
      await Promise.all([...sessions.keys()].map((id) => release(id)));
    },
  };
}
