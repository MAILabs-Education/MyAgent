const { contextBridge, ipcRenderer, webUtils } = require("electron");

const invoke = async (method, ...args) => {
  const reply = await ipcRenderer.invoke("orbit:" + method, ...args);
  if (!reply.ok) throw new Error(reply.message);
  return reply.value;
};

function subscribe(channel, listener) {
  const wrapped = (_, payload) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("orbitDesktop", {
  runtime: () => invoke("runtime"),
  probeDocument: () => invoke("probeDocument"),
  session: () => invoke("session"),
  signIn: (options) => invoke("signIn", options),
  signOut: () => invoke("signOut"),
  models: () => invoke("models"),
  probeAgent: (model) => invoke("probeAgent", model),
  listChats: () => invoke("listChats"),
  createChat: () => invoke("createChat"),
  getChat: (id) => invoke("getChat", id),
  setChatPinned: (id, pinned) => invoke("setChatPinned", id, pinned),
  attachDocument: (id) => invoke("attachDocument", id),
  async attachDroppedDocuments(id, files) {
    if (!Array.isArray(files) || files.length === 0 || files.length > 5) {
      throw new Error("Перетащите от одного до пяти файлов за раз.");
    }
    const paths = files.map(file => {
      try {
        const path = webUtils.getPathForFile(file);
        if (path) return path;
      } catch { /* The bridge accepts Finder files only. */ }
      throw new Error("Перетащите обычный файл из Finder.");
    });
    return invoke("attachDroppedDocuments", id, paths);
  },
  chooseProjectFolder: (id) => invoke("chooseProjectFolder", id),
  clearProjectFolder: (id) => invoke("clearProjectFolder", id),
  applyProjectEdit: (id, draftId) => invoke("applyProjectEdit", id, draftId),
  discardProjectEdit: (id, draftId) => invoke("discardProjectEdit", id, draftId),
  startRun: (id, input) => invoke("startRun", id, input),
  retryRun: (id, runId, requestId) => invoke("retryRun", id, runId, requestId),
  cancelRun: (id) => invoke("cancelRun", id),
  runEvents: (id, after) => invoke("runEvents", id, after),
  onRunEvent: (callback) => subscribe("orbit:runEvent", callback),
  openSource: (url) => invoke("openSource", url),
  extensions: () => invoke("extensions"),
  importSkill: () => invoke("importSkill"),
  previewSkillImport: () => invoke("previewSkillImport"),
  applySkillImport: (id, names) => invoke("applySkillImport", id, names),
  setSkill: (name, enabled) => invoke("setSkill", name, enabled),
  readSkillScript: (name, path, digest) => invoke("readSkillScript", name, path, digest),
  setSkillScript: (name, path, digest, approved) => invoke("setSkillScript", name, path, digest, approved),
  deleteSkill: (name) => invoke("deleteSkill", name),
  saveMcp: (server, credential) => invoke("saveMcp", server, credential),
  connectMcpOAuth: (id, clientId) => invoke("connectMcpOAuth", id, clientId),
  cancelMcpOAuth: (id) => invoke("cancelMcpOAuth", id),
  deleteMcp: (id) => invoke("deleteMcp", id),
  setMcpTool: (id, name, enabled) => invoke("setMcpTool", id, name, enabled),
  layout: () => invoke("layout"),
  canvasRead: () => invoke("canvasRead"),
  portfolioRefreshList: () => invoke("portfolioRefreshList"),
  portfolioRefreshSave: (config) => invoke("portfolioRefreshSave", config),
  portfolioRefreshRemove: (tabId) => invoke("portfolioRefreshRemove", tabId),
  onPortfolioRefresh: (callback) => subscribe("orbit:portfolioRefresh", callback),
  canvasPreview: (id) => invoke("canvasPreview", id),
  canvasApply: (id) => invoke("canvasApply", id),
  canvasChange: (action) => invoke("canvasChange", action),
  canvasComponent: (kind) => invoke("canvasComponent", kind),
  canvasImportBackground: () => invoke("canvasImportBackground"),
  canvasImage: (id, draft) => invoke("canvasImage", id, draft ?? null),
  canvasBackgroundStart: (draft) => invoke("canvasBackgroundStart", draft ?? null),
  canvasBackgroundFrame: (id, input) => invoke("canvasBackgroundFrame", id, input),
  canvasBackgroundStop: (id) => invoke("canvasBackgroundStop", id),
  canvasMount: (id, draft, bounds) => invoke("canvasMount", id, draft ?? null, bounds),
  canvasResize: (bounds) => invoke("canvasResize", bounds),
  canvasFocus: () => invoke("canvasFocus"),
  canvasUnmount: () => invoke("canvasUnmount"),
  onCanvasChanged: (callback) => subscribe("orbit:canvasChanged", callback),
  onCanvasGuestFailed: (callback) => subscribe("orbit:canvasGuestFailed", callback),
  onLayoutChange: (callback) => subscribe("orbit:layoutChanged", callback),
  onSettingsRequest: (callback) => subscribe("orbit:settingsRequested", () => callback()),
});
