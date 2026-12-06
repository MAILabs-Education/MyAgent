import { join } from "node:path";
import { mkdirSync, realpathSync } from "node:fs";
import { listModels } from "../../agent/provider.js";
import type { McpConfig, McpCredential } from "../../shared/desktop.js";
import { createExtensions } from "../extensions/index.js";
import type { WorkerCredentialReply, WorkerCredentialRequest, WorkerEvent, WorkerReply, WorkerRequest } from "./messages.js";
import { probeAgent, probeDocument, probeRuntime } from "./probe.js";
import { approveProjectRoot } from "./project-files.js";
import { createPortfolioRefresh } from "./portfolio-refresh.js";
import { createWorkspace } from "./workspace.js";

if (!process.parentPort) throw new Error("Orbit desktop worker requires a parent message port.");
const parent = process.parentPort;
const directory = process.argv[2];
if (!directory) throw new Error("Orbit desktop worker requires a profile directory.");

const extensions = new Map<string, ReturnType<typeof createExtensions>>();
const suspendedOwners = new Set<string>();
const credentialRequests = new Map<number, { ownerId: string; finish: (value: McpCredential | null) => void }>();
let nextCredentialRequest = 0;

function openCredential(ownerId: string, config: McpConfig, sealed: string) {
  ensureActive(ownerId);
  return new Promise<McpCredential>((resolve, reject) => {
    const id = ++nextCredentialRequest;
    const finish = (value: McpCredential | null) => {
      credentialRequests.delete(id);
      clearTimeout(timer);
      if (value) resolve(value);
      else reject(new Error("Не удалось прочитать данные доступа MCP из Связки ключей."));
    };
    const timer = setTimeout(() => finish(null), 28_000);
    credentialRequests.set(id, { ownerId, finish });
    try { parent.postMessage({ type: "mcp.credential.open", id, ownerId, config, sealed } satisfies WorkerCredentialRequest); }
    catch { finish(null); }
  });
}

function ensureActive(ownerId: string) {
  if (suspendedOwners.has(ownerId)) throw new Error("Войдите в аккаунт ChatGPT снова.");
}

function profile(ownerId: string) {
  ensureActive(ownerId);
  if (!/^[\w-]{43}$/u.test(ownerId)) throw new Error("Некорректный профиль Orbit.");
  let service = extensions.get(ownerId);
  if (!service) {
    service = createExtensions(join(directory, "extensions", ownerId), (config, sealed) => openCredential(ownerId, config, sealed));
    extensions.set(ownerId, service);
  }
  return service;
}

mkdirSync(directory, { recursive: true, mode: 0o700 });
const workspace = createWorkspace(join(directory, "orbit.sqlite"), {
  profilePath: realpathSync(directory),
  publish(ownerId, record) {
    const event: WorkerEvent = { type: "run.event", ownerId, record };
    parent.postMessage(event);
  },
  agentContext: (ownerId, selected, signal) => profile(ownerId).agentContext(selected, signal),
});
const portfolioRefresh = createPortfolioRefresh(join(directory, "orbit.sqlite"), {
  fetchSnapshot: (ownerId, rule, signal) => profile(ownerId).readPortfolio(rule.serverId, rule.toolName, signal),
  publish(ownerId, event) {
    parent.postMessage({ type: "portfolio.refresh", ownerId, event } satisfies WorkerEvent);
  },
});

async function dispatch(request: WorkerRequest): Promise<Extract<WorkerReply, { ok: true }>["value"]> {
  const { method, input } = request;
  if (input && typeof input === "object" && "ownerId" in input
      && method !== "activateOwner" && method !== "cancelOwner" && method !== "runEvents") {
    ensureActive(input.ownerId);
  }
  switch (method) {
    case "runtime": return probeRuntime();
    case "probeDocument": return probeDocument(input);
    case "models": return listModels(input);
    case "probeAgent": return probeAgent(input);
    case "listChats": return workspace.list(input.ownerId);
    case "createChat": return workspace.create(input.ownerId);
    case "getChat": return workspace.get(input.ownerId, input.chatId);
    case "setChatPinned": workspace.setChatPinned(input.ownerId, input.chatId, input.pinned); return;
    case "attachDocument": return workspace.attach(input.ownerId, input.chatId, input.filePath);
    case "setProjectFolder": {
      const folder = await approveProjectRoot(input.path);
      ensureActive(input.ownerId);
      workspace.changeProjectFolder(input.ownerId, input.chatId, folder);
      return { name: folder.name };
    }
    case "clearProjectFolder":
      workspace.changeProjectFolder(input.ownerId, input.chatId);
      return;
    case "applyProjectEdit":
      await workspace.applyProjectEdit(input.ownerId, input.chatId, input.id);
      return;
    case "discardProjectEdit":
      workspace.discardProjectEdit(input.ownerId, input.chatId, input.id);
      return;
    case "startRun": return workspace.start(input.ownerId, input.chatId, input.accessToken, input.request);
    case "retryRun": return workspace.retry(input.ownerId, input.chatId, input.runId, input.accessToken, input.requestId);
    case "cancelRun":
      workspace.cancel(input.ownerId, input.runId);
      return;
    case "cancelOwner":
      if (input.disconnect) {
        portfolioRefresh.suspend(input.ownerId);
        suspendedOwners.add(input.ownerId);
        for (const request of credentialRequests.values()) {
          if (request.ownerId === input.ownerId) request.finish(null);
        }
        const service = extensions.get(input.ownerId);
        extensions.delete(input.ownerId);
        workspace.cancelOwner(input.ownerId, true);
        await service?.close();
      } else workspace.cancelOwner(input.ownerId);
      return;
    case "activateOwner":
      suspendedOwners.delete(input.ownerId);
      portfolioRefresh.activate(input.ownerId);
      return;
    case "runEvents": return workspace.events(input.ownerId, input.runId, input.after);
    case "sourceAllowed": return workspace.hasSource(input.ownerId, input.url);
    case "canvasRead": return workspace.canvas.read(input.ownerId, input.seed);
    case "portfolioRefreshList": return portfolioRefresh.list(input.ownerId);
    case "portfolioRefreshSave": return portfolioRefresh.save(input.ownerId, input.config);
    case "portfolioRefreshRemove": return portfolioRefresh.remove(input.ownerId, input.tabId);
    case "canvasPreview": return workspace.canvas.preview(input.ownerId, input.id);
    case "canvasApply": return portfolioRefresh.applyDraft(input.ownerId, workspace.canvas, input.id, async serverIds => {
      const sources = await profile(input.ownerId).portfolioSources(serverIds);
      ensureActive(input.ownerId);
      return sources;
    });
    case "canvasChange": {
      const state = workspace.canvas.change(input.ownerId, input.action);
      portfolioRefresh.reconcile(input.ownerId, state.design);
      return state;
    }
    case "canvasComponent": {
      const draft = workspace.canvas.prepareComponent(input.ownerId, input.kind);
      workspace.canvas.commitLocalDraft(input.ownerId, draft);
      return draft;
    }
    case "canvasLocalDraft": {
      const draft = workspace.canvas.prepare(input.ownerId, workspace.canvas.read(input.ownerId).rev, input.operations, input.summary);
      workspace.canvas.commitLocalDraft(input.ownerId, draft);
      return draft;
    }
    case "canvasGetTabState": return workspace.canvas.getTabState(input.ownerId, input.tabId, input.stateVersion);
    case "canvasSetTabState": return workspace.canvas.setTabState(input.ownerId, input.tabId, input.stateVersion, input.expectedVersion, input.value);
    case "extensions": return profile(input.ownerId).list();
    case "importSkill": return profile(input.ownerId).importSkill(input.path);
    case "previewSkillImport": return profile(input.ownerId).previewSkillImport(input.directory);
    case "applySkillImport": return profile(input.ownerId).applySkillImport(input.id, input.names);
    case "setSkill": return profile(input.ownerId).setSkill(input.name, input.enabled);
    case "readSkillScript": return profile(input.ownerId).readSkillScript(input.name, input.path, input.digest);
    case "setSkillScript": return profile(input.ownerId).setSkillScript(input.name, input.path, input.digest, input.approved);
    case "deleteSkill": return profile(input.ownerId).deleteSkill(input.name);
    case "saveMcp": return profile(input.ownerId).saveMcp(input.server, input.credential);
    case "getMcpOAuthTarget": return profile(input.ownerId).getMcpOAuthTarget(input.id);
    case "getMcpOAuthMarker": return profile(input.ownerId).getMcpOAuthMarker(input.id);
    case "installMcpOAuth": return profile(input.ownerId).installMcpOAuth(input.id, input.url, input.revision, input.marker);
    case "deleteMcp": return profile(input.ownerId).deleteMcp(input.id);
    case "setMcpTool": return profile(input.ownerId).setMcpTool(input.id, input.name, input.enabled);
    case "shutdown":
      try { await portfolioRefresh.close(); await workspace.close(); }
      finally { await Promise.allSettled([...extensions.values()].map((service) => service.close())); }
      return;
  }
}

parent.on("message", async ({ data }: { data: WorkerRequest | WorkerCredentialReply }) => {
  if ("type" in data) {
    credentialRequests.get(data.id)?.finish(data.value);
    return;
  }
  try {
    parent.postMessage({ id: data.id, ok: true, value: await dispatch(data) } satisfies WorkerReply);
  } catch (error) {
    let message = "Не удалось выполнить операцию Orbit.";
    if (error instanceof Error && error.name === "TimeoutError") message = "Превышено время ожидания. Попробуйте ещё раз.";
    else if (error instanceof Error && !("code" in error && String(error.code).startsWith("ERR_SQLITE"))) message = error.message;
    parent.postMessage({ id: data.id, ok: false, error: message } satisfies WorkerReply);
  }
});
