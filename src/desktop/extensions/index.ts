import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PortfolioRefreshSource } from "../../shared/canvas.js";
import type { ExtensionState, McpConfig, SkillImportPreview } from "../../shared/desktop.js";
import { isMcpCredentialEndpoint } from "../../shared/mcp-auth.js";
import type { SealedMcpCredential } from "../auth/mcp-credentials.js";
import { connectionKey, createMcpConnections, isMcpOAuthMarker, isPortfolioSource, mcpConfig, publicMcpConfig, type OpenMcpCredential, type SavedMcp } from "./mcp.js";
import { runSkillScript } from "./script-runner.js";
import { discoverSkillImport, findSkillScript, MAX_SKILL_IMPORT_CANDIDATES, readSkill, skillContext, type StoredSkill } from "./skills.js";

type Settings = { skills: StoredSkill[]; servers: SavedMcp[] };
type StagedSkill = { skill: StoredSkill; installed?: StoredSkill };
type StagedImport = { id: string; candidates: Map<string, StagedSkill>; expiresAt: number; timer: NodeJS.Timeout };

const SKILL_IMPORT_TTL = 10 * 60_000;

function isEnabledOAuthTarget(server: SavedMcp | undefined): server is SavedMcp & { transport: { type: "http"; url: string } } {
  const url = server?.enabled && server.transport.type === "http" ? URL.parse(server.transport.url) : null;
  return Boolean(url && isMcpCredentialEndpoint(url));
}

function storedOAuthMarker(server: SavedMcp | undefined) {
  const credential = server?.credential;
  if (credential?.info.type === "oauth" && isMcpOAuthMarker(credential.sealed)) return credential.sealed;
}

function replaceSkill(skill: StoredSkill, installed: StoredSkill | undefined): StoredSkill {
  return {
    ...skill,
    enabled: installed?.enabled ?? true,
    scriptEpoch: installed?.scriptEpoch,
    scripts: skill.scripts?.map(script => ({
      ...script, approvalId: findSkillScript(installed, script.path, script.digest)?.approvalId,
    })),
  };
}

function installSkills(settings: Settings, skills: StoredSkill[]) {
  const selected = new Set(skills.map(({ name }) => name));
  const installed = new Map(settings.skills.map((skill) => [skill.name, skill]));
  return {
    ...settings,
    skills: [...settings.skills.filter(({ name }) => !selected.has(name)),
      ...skills.map(skill => replaceSkill(skill, installed.get(skill.name)))],
  };
}

export function createExtensions(dataDir: string, openCredential?: OpenMcpCredential, runScript = runSkillScript) {
  const file = join(dataDir, "extensions.json");
  const mcp = createMcpConnections(openCredential);
  let staged: StagedImport | undefined;
  let scanning = false;
  let applying = false;
  let closed = false;
  const loaded = readFile(file, "utf8").then(async (json) => {
    const data: Settings = JSON.parse(json);
    if (!Array.isArray(data.skills) || !Array.isArray(data.servers)) throw new Error("Не удалось прочитать настройки расширений.");
    await mcp.configure(data.servers);
    return data;
  }).catch((error: NodeJS.ErrnoException): Settings => {
    if (error.code === "ENOENT") return { skills: [], servers: [] };
    throw error;
  });
  // The actual eligibility check happens again at tool invocation, after any changes to grants.
  let current = loaded;
  void current.catch(() => undefined);

  function mutate(change: (data: Settings) => Promise<Settings> | Settings) {
    const before = current;
    const next = before.then(async (data) => {
      const updated = await change(data);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const draft = file + "." + randomUUID();
      try {
        await writeFile(draft, JSON.stringify(updated), { mode: 0o600, flag: "wx" });
        await rename(draft, file);
        await mcp.configure(updated.servers);
      } finally {
        await rm(draft, { force: true });
      }
      return updated;
    });
    current = next.catch(() => before);
    return next;
  }

  async function list(): Promise<ExtensionState> {
    const { skills, servers } = await current;
    return {
      skills: skills.map((skill) => ({
        name: skill.name, description: skill.description, enabled: skill.enabled,
        ...(skill.scripts?.length ? { scripts: skill.scripts.map(({ path, digest, approvalId }) => ({
          path, digest, approved: Boolean(approvalId && findSkillScript(skill, path, digest)),
        })) } : {}),
      })),
      servers: (await Promise.all(servers.map((server) => mcp.inspect(server)))).map(({ info }) => info),
    };
  }

  async function grantedTools(server: SavedMcp, signal?: AbortSignal) {
    const { raw } = await mcp.inspect(server, signal);
    return raw.filter(({ name }) => server.granted.includes(name));
  }

  function portfolioSources(server: SavedMcp, tools: Awaited<ReturnType<typeof grantedTools>>): PortfolioRefreshSource[] {
    return tools.filter(isPortfolioSource).map(({ name }) => ({ serverId: server.id, serverName: server.name, toolName: name }));
  }

  function discardImport(batch = staged) {
    if (!batch || staged !== batch) return;
    clearTimeout(batch.timer);
    staged = undefined;
  }

  return {
    list,
    async importSkill(path: string) {
      const skill = await readSkill(path);
      await mutate(data => installSkills(data, [skill]));
      return list();
    },
    async previewSkillImport(directory: string): Promise<SkillImportPreview> {
      if (closed || scanning || applying) throw new Error("Предпросмотр импорта скиллов сейчас недоступен.");
      discardImport();
      scanning = true;
      try {
        const { candidates, skipped, limited } = await discoverSkillImport(directory);
        const { skills } = await current;
        if (closed) throw new Error("Предпросмотр импорта скиллов закрыт.");
        const installed = new Map(skills.map(skill => [skill.name, skill]));
        const id = randomUUID();
        const timer = setTimeout(() => { if (staged?.id === id) discardImport(); }, SKILL_IMPORT_TTL).unref();
        staged = {
          id, expiresAt: Date.now() + SKILL_IMPORT_TTL, timer,
          candidates: new Map(candidates.map(({ skill }) => [skill.name, { skill, installed: installed.get(skill.name) }])),
        };
        return {
          id, skipped, limited,
          candidates: candidates.map(({ skill, hasScripts }) => ({
            name: skill.name, description: skill.description, installed: installed.has(skill.name),
            references: skill.references?.length ?? 0, hasScripts,
            ...(skill.scripts?.length ? { runnableScripts: skill.scripts.length } : {}),
          })),
        };
      } finally { scanning = false; }
    },
    async applySkillImport(id: string, names: string[]) {
      const batch = staged;
      if (closed || applying || !batch || batch.id !== id || batch.expiresAt <= Date.now()) {
        if (batch && batch.expiresAt <= Date.now()) discardImport(batch);
        throw new Error("Предпросмотр импорта устарел. Откройте папку скиллов заново.");
      }
      if (!names.length || names.length > MAX_SKILL_IMPORT_CANDIDATES) {
        throw new Error("Выберите скиллы из предпросмотра.");
      }
      const requested = new Set(names);
      const selected = [...batch.candidates.values()].filter(({ skill }) => requested.has(skill.name));
      if (requested.size !== names.length || selected.length !== names.length) {
        throw new Error("Выберите скиллы из предпросмотра.");
      }
      applying = true;
      try {
        await mutate((data) => {
          if (staged !== batch || batch.expiresAt <= Date.now()) throw new Error("Предпросмотр импорта устарел.");
          const installed = new Map(data.skills.map(skill => [skill.name, skill]));
          for (const { skill, installed: original } of selected) {
            const replacement = installed.get(skill.name);
            if (replacement?.body !== original?.body || replacement?.description !== original?.description ||
              replacement?.references !== original?.references) {
              discardImport(batch);
              throw new Error("Установленный скилл изменился. Откройте предпросмотр заново.");
            }
          }
          return installSkills(data, selected.map(({ skill }) => skill));
        });
        discardImport(batch);
      } finally { applying = false; }
      return list();
    },
    async setSkill(name: string, enabled: boolean) {
      await mutate((data) => ({
        ...data,
        skills: data.skills.map(skill => skill.name === name && skill.enabled !== enabled
          ? { ...skill, enabled, ...(skill.scripts?.length ? { scriptEpoch: randomUUID() } : {}) } : skill),
      }));
      return list();
    },
    async readSkillScript(name: string, path: string, digest: string) {
      const { skills } = await current;
      const script = findSkillScript(skills.find(skill => skill.name === name), path, digest);
      if (closed || !script) throw new Error("Этот скрипт скилла не установлен или его версия изменилась.");
      return script.source;
    },
    async setSkillScript(name: string, path: string, digest: string, approved: boolean) {
      if (typeof approved !== "boolean") throw new Error("Укажите разрешение для скрипта скилла.");
      await mutate((data) => {
        const skill = data.skills.find(item => item.name === name);
        const script = findSkillScript(skill, path, digest);
        if (closed || !script) throw new Error("Этот скрипт скилла не установлен или его версия изменилась.");
        const approvalId = approved ? script.approvalId ?? randomUUID() : undefined;
        return {
          ...data,
          skills: data.skills.map(item => item === skill ? {
            ...item, scripts: item.scripts?.map(entry => entry === script ? { ...entry, approvalId } : entry),
          } : item),
        };
      });
      return list();
    },
    async deleteSkill(name: string) {
      await mutate((data) => ({ ...data, skills: data.skills.filter((skill) => skill.name !== name) }));
      return list();
    },
    async saveMcp(config: McpConfig, credential?: SealedMcpCredential | null) {
      const checked = mcpConfig.safeParse(config);
      if (!checked.success) throw new Error("Проверьте имя и параметры подключения MCP.");
      if (credential?.info.type === "oauth") throw new Error("Подключите сервер MCP через OAuth.");
      const next = checked.data;
      await mutate((data) => {
        const previous = data.servers.find(({ id }) => id === next.id);
        const sameTransport = previous && connectionKey(previous) === connectionKey(next);
        const credentialChanged = credential !== undefined && (credential !== null || previous?.credential !== undefined);
        const preserveGrants = sameTransport && !credentialChanged;
        const entry: SavedMcp = {
          ...next,
          credential: credential === undefined && sameTransport ? previous.credential : credential ?? undefined,
          connectionRevision: preserveGrants && previous.enabled === next.enabled ? previous.connectionRevision : randomUUID(),
          granted: preserveGrants ? previous.granted : [],
        };
        return { ...data, servers: [...data.servers.filter(({ id }) => id !== next.id), entry] };
      });
      return list();
    },
    async getMcpOAuthTarget(id: string) {
      const { servers } = await current;
      const server = servers.find(item => item.id === id);
      if (closed || !isEnabledOAuthTarget(server)) {
        throw new Error("Для OAuth включите сервер MCP с адресом HTTPS или локальным loopback.");
      }
      return { config: publicMcpConfig(server), revision: server.connectionRevision, oauthMarker: storedOAuthMarker(server) };
    },
    async getMcpOAuthMarker(id: string) {
      const { servers } = await current;
      return storedOAuthMarker(servers.find(item => item.id === id));
    },
    async installMcpOAuth(id: string, url: string, revision: string | undefined, marker: string) {
      if (!isMcpOAuthMarker(marker)) throw new Error("Не удалось сохранить подключение OAuth для MCP.");
      await mutate((data) => {
        const server = data.servers.find(item => item.id === id);
        if (closed || !isEnabledOAuthTarget(server) || server.transport.url !== url || server.connectionRevision !== revision) {
          throw new Error("Подключение MCP изменилось. Начните вход через OAuth заново.");
        }
        const entry: SavedMcp = {
          ...server, credential: { info: { type: "oauth" }, sealed: marker }, connectionRevision: randomUUID(), granted: [],
        };
        return { ...data, servers: data.servers.map(item => item === server ? entry : item) };
      });
      return list();
    },
    async deleteMcp(id: string) {
      await mutate((data) => ({ ...data, servers: data.servers.filter((server) => server.id !== id) }));
      return list();
    },
    async setMcpTool(id: string, name: string, enabled: boolean) {
      await mutate(async (data) => {
        const config = data.servers.find((server) => server.id === id);
        if (!config) throw new Error("Такой сервер MCP не найден.");
        if (enabled && !(await mcp.inspect(config)).raw.some((tool) => tool.name === name)) {
          throw new Error("Инструмент MCP сейчас недоступен.");
        }
        return {
          ...data,
          servers: data.servers.map((server) => server.id === id
            ? { ...server, granted: enabled ? [...new Set([...server.granted, name])] : server.granted.filter((grant) => grant !== name) }
            : server),
        };
      });
      return list();
    },
    async readPortfolio(id: string, name: string, signal: AbortSignal): Promise<unknown> {
      const getConfig = async () => closed ? undefined : (await current).servers.find(server => server.id === id);
      const config = await getConfig();
      if (!config?.enabled || !config.granted.includes(name)) throw new Error("Доступ к источнику MCP выключен.");
      const { info, raw } = await mcp.inspect(config, signal);
      const tool = raw.find(candidate => candidate.name === name);
      if (!tool) throw new Error(info.error ?? "Источник MCP недоступен.");
      return mcp.readPortfolio(config, tool, getConfig, signal);
    },
    async portfolioSources(serverIds: ReadonlySet<string>) {
      const { servers } = await current;
      const selected = servers.filter(server => serverIds.has(server.id) && server.enabled && server.granted.length);
      const results = await Promise.all(selected.map(async server => portfolioSources(server, await grantedTools(server))));
      return results.flat();
    },
    async agentContext(selectedSkills?: string[], signal?: AbortSignal) {
      signal?.throwIfAborted();
      const { skills, servers } = await current;
      const chosen = skillContext(skills, selectedSkills, async (name) => {
        const { skills } = await current;
        return closed ? undefined : skills.find(skill => skill.name === name);
      }, runScript);
      const active = servers.filter(({ enabled, granted }) => enabled && granted.length);
      const results = await Promise.all(active.map(async (server) => {
        const tools = await grantedTools(server, signal);
        return {
          portfolioSources: portfolioSources(server, tools),
          tools: tools.map(tool => mcp.allowedTool(server, tool, async () => (await current).servers.find(({ id }) => id === server.id))),
        };
      }));
      return { instructions: chosen.instructions, tools: [...chosen.tools, ...results.flatMap(result => result.tools)],
        portfolioSources: results.flatMap(result => result.portfolioSources) };
    },
    close() {
      closed = true;
      discardImport();
      return mcp.close();
    },
  };
}
