import { z } from "zod";
import type { McpConfig, McpCredential, McpCredentialInfo } from "../../shared/desktop.js";
import { isMcpCredentialEndpoint, mcpBearerMaxLength, mcpEnvNameMaxLength, mcpEnvNamePattern, mcpEnvValueMaxLength } from "../../shared/mcp-auth.js";

export type SecureStorage = {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(input: string): Promise<Buffer>;
  decryptStringAsync(input: Buffer): Promise<{ result: string }>;
};

export type SealedMcpCredential = { info: McpCredentialInfo; sealed: string };

const credentialSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("bearer"),
    token: z.string().max(mcpBearerMaxLength).regex(/^[A-Za-z0-9._~+\/-]+=*$/u),
  }),
  z.strictObject({
    type: z.literal("env"),
    name: z.string().max(mcpEnvNameMaxLength).regex(mcpEnvNamePattern),
    value: z.string().min(1).max(mcpEnvValueMaxLength).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
  }),
]);
const sealedSchema = z.strictObject({ version: z.literal(1), binding: z.string(), credential: credentialSchema });

function binding(ownerId: string, { id, transport }: McpConfig) {
  return JSON.stringify(transport.type === "http"
    ? [ownerId, id, transport.type, transport.url]
    : [ownerId, id, transport.type, transport.command, transport.args]);
}

function checkCredential(config: McpConfig, value: unknown): McpCredential {
  const parsed = credentialSchema.safeParse(value);
  if (!parsed.success || (parsed.data.type === "bearer") !== (config.transport.type === "http")) {
    throw new Error("Проверьте данные доступа MCP и выбранный транспорт.");
  }
  if (config.transport.type === "http") {
    const url = URL.parse(config.transport.url);
    if (!url || !isMcpCredentialEndpoint(url)) {
      throw new Error("Для токена MCP укажите HTTPS или локальный адрес loopback.");
    }
  }
  return parsed.data;
}

const storageError = () => new Error("Не удалось сохранить данные доступа MCP в Связке ключей macOS.");

export function createMcpCredentialCodec(storage: SecureStorage) {
  return {
    async seal(ownerId: string, config: McpConfig, input: unknown): Promise<SealedMcpCredential> {
      const credential = checkCredential(config, input);
      const info: McpCredentialInfo = credential.type === "bearer"
        ? { type: "bearer" } : { type: "env", name: credential.name };
      try {
        if (!await storage.isAsyncEncryptionAvailable()) throw storageError();
        const data = JSON.stringify({ version: 1, binding: binding(ownerId, config), credential });
        const sealed = await storage.encryptStringAsync(data);
        return { info, sealed: sealed.toString("base64") };
      } catch {
        throw storageError();
      }
    },
    async open(ownerId: string, config: McpConfig, sealed: string): Promise<McpCredential> {
      try {
        if (!sealed || sealed.length > 512_000 || !await storage.isAsyncEncryptionAvailable()) throw storageError();
        const { result } = await storage.decryptStringAsync(Buffer.from(sealed, "base64"));
        const record = sealedSchema.parse(JSON.parse(result));
        if (record.binding !== binding(ownerId, config)) throw storageError();
        return checkCredential(config, record.credential);
      } catch {
        throw new Error("Не удалось прочитать данные доступа MCP. Проверьте разрешение в Связке ключей или введите токен заново.");
      }
    },
  };
}
