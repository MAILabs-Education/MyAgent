import type { DocumentInfo, ModelInfo, ProjectFolder } from "../../shared/contracts.js";
import type { CanvasDesign, CanvasDraft, CanvasState, PortfolioRefreshConfig, PortfolioRefreshEvent, PortfolioRefreshRule } from "../../shared/canvas.js";
import type {
  DesktopAgentProbe, DesktopChatDetail, DesktopChatSummary, DesktopRuntime, DesktopRunRequest, DocumentProbe, ExtensionState, LayoutComponentKind, McpConfig, McpCredential, RunRecord, SkillImportPreview,
} from "../../shared/desktop.js";
import type { SealedMcpCredential } from "../auth/mcp-credentials.js";

type Owner = { ownerId: string };
type OwnerChat = Owner & { chatId: string };
type OwnerRun = Owner & { runId: string };

export type WorkerMethods = {
  runtime: { input: null; output: Omit<DesktopRuntime, "electron"> };
  probeDocument: { input: string; output: DocumentProbe };
  models: { input: string; output: ModelInfo[] };
  probeAgent: { input: { accessToken: string; model: string }; output: DesktopAgentProbe };
  listChats: { input: Owner; output: DesktopChatSummary[] };
  createChat: { input: Owner; output: DesktopChatDetail };
  getChat: { input: OwnerChat; output: DesktopChatDetail };
  setChatPinned: { input: OwnerChat & { pinned: boolean }; output: undefined };
  attachDocument: { input: OwnerChat & { filePath: string }; output: DocumentInfo };
  setProjectFolder: { input: OwnerChat & { path: string }; output: ProjectFolder };
  clearProjectFolder: { input: OwnerChat; output: undefined };
  applyProjectEdit: { input: OwnerChat & { id: string }; output: undefined };
  discardProjectEdit: { input: OwnerChat & { id: string }; output: undefined };
  startRun: { input: OwnerChat & { accessToken: string; request: DesktopRunRequest }; output: { runId: string } };
  retryRun: { input: OwnerRun & OwnerChat & { accessToken: string; requestId: string }; output: { runId: string } };
  cancelRun: { input: OwnerRun; output: undefined };
  cancelOwner: { input: Owner & { disconnect?: boolean }; output: undefined };
  activateOwner: { input: Owner; output: undefined };
  runEvents: { input: OwnerRun & { after?: number }; output: RunRecord[] };
  sourceAllowed: { input: Owner & { url: string }; output: boolean };
  canvasRead: { input: Owner & { seed?: CanvasDesign }; output: CanvasState };
  portfolioRefreshList: { input: Owner; output: PortfolioRefreshRule[] };
  portfolioRefreshSave: { input: Owner & { config: PortfolioRefreshConfig }; output: PortfolioRefreshRule[] };
  portfolioRefreshRemove: { input: Owner & { tabId: string }; output: PortfolioRefreshRule[] };
  canvasPreview: { input: Owner & { id: string }; output: CanvasDraft };
  canvasApply: { input: Owner & { id: string }; output: CanvasState };
  canvasChange: { input: Owner & { action: "undo" | "redo" | "reset" }; output: CanvasState };
  canvasComponent: { input: Owner & { kind: LayoutComponentKind }; output: CanvasDraft };
  canvasLocalDraft: { input: Owner & { operations: unknown; summary: string }; output: CanvasDraft };
  canvasGetTabState: { input: Owner & { tabId: string; stateVersion: number }; output: { value: unknown; version: number } };
  canvasSetTabState: { input: Owner & { tabId: string; stateVersion: number; expectedVersion: number; value: unknown }; output: { version: number } };
  extensions: { input: Owner; output: ExtensionState };
  importSkill: { input: Owner & { path: string }; output: ExtensionState };
  previewSkillImport: { input: Owner & { directory: string }; output: SkillImportPreview };
  applySkillImport: { input: Owner & { id: string; names: string[] }; output: ExtensionState };
  setSkill: { input: Owner & { name: string; enabled: boolean }; output: ExtensionState };
  readSkillScript: { input: Owner & { name: string; path: string; digest: string }; output: string };
  setSkillScript: { input: Owner & { name: string; path: string; digest: string; approved: boolean }; output: ExtensionState };
  deleteSkill: { input: Owner & { name: string }; output: ExtensionState };
  saveMcp: { input: Owner & { server: McpConfig; credential?: SealedMcpCredential | null }; output: ExtensionState };
  getMcpOAuthTarget: { input: Owner & { id: string }; output: { config: McpConfig; revision?: string; oauthMarker?: string } };
  getMcpOAuthMarker: { input: Owner & { id: string }; output: string | undefined };
  installMcpOAuth: { input: Owner & { id: string; url: string; revision?: string; marker: string }; output: ExtensionState };
  deleteMcp: { input: Owner & { id: string }; output: ExtensionState };
  setMcpTool: { input: Owner & { id: string; name: string; enabled: boolean }; output: ExtensionState };
  shutdown: { input: null; output: undefined };
};

type WorkerMethod = keyof WorkerMethods;

export type WorkerRequest = {
  [K in WorkerMethod]: { id: number; method: K; input: WorkerMethods[K]["input"] };
}[WorkerMethod];

export type WorkerReply = { id: number } & (
  | { ok: true; value: WorkerMethods[WorkerMethod]["output"] }
  | { ok: false; error: string }
);

export type WorkerEvent = { type: "run.event"; ownerId: string; record: RunRecord }
  | { type: "portfolio.refresh"; ownerId: string; event: PortfolioRefreshEvent };

export type WorkerCredentialRequest = Owner & {
  type: "mcp.credential.open";
  id: number;
  config: McpConfig;
  sealed: string;
};
export type WorkerCredentialReply = { type: "mcp.credential.opened"; id: number; value: McpCredential | null };
