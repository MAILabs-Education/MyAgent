import type { AgentAnswer, ModelInfo, SessionInfo, ToolStep } from "./contracts.js";
import type { CanvasDraft, CanvasDraftRef, CanvasState, PortfolioRefreshConfig, PortfolioRefreshEvent, PortfolioRefreshRule } from "./canvas.js";

export type CanvasBounds = { x: number; y: number; width: number; height: number };
export type CanvasFrameInput = { elapsedMs: number; viewport: { width: number; height: number } };
export type CanvasGlyph = { x: number; y: number; glyph: string; color: "ink" | "muted" | "accent"; size: number };

export type DesktopRuntime = {
  electron: string;
  node: string;
  fts5: boolean;
};

export type DocumentProbe = {
  name: string;
  location: string;
  excerpt: string;
};

export type DesktopAgentProbe = AgentAnswer & { tools: ToolStep[] };

export interface DesktopBridge {
  runtime(): Promise<DesktopRuntime>;
  probeDocument(): Promise<DocumentProbe | null>;
  session(): Promise<SessionInfo>;
  signIn(options?: { enablePlan?: boolean; newAccount?: boolean }): Promise<SessionInfo>;
  signOut(): Promise<{ revoked: boolean }>;
  models(): Promise<ModelInfo[]>;
  probeAgent(model: string): Promise<DesktopAgentProbe>;
}

import type { ApiError, ChatDetail, ChatSummary, DocumentInfo, ProjectFolder, RunEvent, RunRequest } from "./contracts.js";

export type SkillScriptInfo = { path: string; digest: string; approved: boolean };
export type SkillInfo = { name: string; description: string; enabled: boolean; scripts?: SkillScriptInfo[] };
export type SkillImportCandidate = {
  name: string;
  description: string;
  installed: boolean;
  references: number;
  hasScripts: boolean;
  runnableScripts?: number;
};
export type SkillImportPreview = { id: string; candidates: SkillImportCandidate[]; skipped: number; limited: boolean };
export type McpConfig = {
  id: string;
  name: string;
  enabled: boolean;
  transport: { type: "stdio"; command: string; args: string[] } | { type: "http"; url: string };
};
export type McpCredential =
  | { type: "bearer"; token: string }
  | { type: "env"; name: string; value: string };
export type McpCredentialInfo = { type: "bearer" } | { type: "env"; name: string } | { type: "oauth" };
export type McpInfo = McpConfig & {
  connected: boolean;
  error?: string;
  errorCode?: "auth_required";
  credential?: McpCredentialInfo;
  tools: { name: string; description?: string; enabled: boolean; readOnly?: true }[];
};
export type ExtensionState = { skills: SkillInfo[]; servers: McpInfo[] };
export type RunRecord = { runId: string; seq: number; event: RunEvent };
export type DesktopRunRequest = RunRequest & { skills?: string[]; canvasTabId?: string };
export type DesktopRunSettings = Pick<DesktopRunRequest, "model" | "web" | "skills" | "canvasTabId"> & { canvasStateVersion?: number };
export type DesktopRetry = { runId: string; settings?: DesktopRunSettings; error?: ApiError };
export type DesktopChatDetail = ChatDetail & { retry?: DesktopRetry; canvasDrafts?: Record<string, CanvasDraftRef> };
export type DesktopChatSummary = ChatSummary & { pinned?: boolean; project?: { id: string; name: string } };
export type DroppedDocumentsResult = { added: DocumentInfo[]; rejected: { name: string; message: string }[] };

export type LayoutBuiltinPanel = "sessions" | "settings" | "trace" | "sources" | "extensions" | "attachments" | "signal";
export type LayoutPanel = LayoutBuiltinPanel | `custom:${string}`;
export type LayoutDock = { mode: "tabs" | "stack"; size: "narrow" | "regular" | "wide"; panels: LayoutPanel[] };
export const layoutNavigationTargets = ["trace", "sources", "components", "workspace", "attachments", "extensions", "signal"] as const;
export type LayoutNavigationTarget = typeof layoutNavigationTargets[number] | `custom:${string}`;
export type LayoutNavigationItem = { title: string; mark: string; target: LayoutNavigationTarget };
export const defaultNavigation: LayoutNavigationItem[] = [
  { title: "Проект", mark: "d", target: "workspace" },
  { title: "Компоненты", mark: "*", target: "components" },
];
export type LayoutWidgetKind = "row" | "column" | "status" | "sources" | "workspace" | "trace" | "attachments" | "signal" | "extensions" | "sessions" | "settings";
export type LayoutComponentKind = Exclude<LayoutWidgetKind, "row" | "column">;
export const layoutComponents: Record<LayoutComponentKind, { title: string; mark: string; description: string }> = {
  sessions: { title: "Чаты", mark: "[:]", description: "История чатов и переход между ними." },
  settings: { title: "Настройки", mark: "[=]", description: "Доступ к аккаунту, оформлению и возможностям Orbit." },
  status: { title: "Статус", mark: "[.]", description: "Текущее состояние агента и активная модель." },
  sources: { title: "Источники", mark: "[#]", description: "Цитаты из документов и ссылки из веб-поиска." },
  workspace: { title: "Рабочая папка", mark: "[>]", description: "Подключённая папка и правки на проверку." },
  trace: { title: "Трасса", mark: "[~]", description: "Вызовы инструментов в ответе агента." },
  attachments: { title: "Вложения", mark: "[+]", description: "Документы текущего чата и добавление файлов." },
  signal: { title: "ASCII-сигнал", mark: "[*]", description: "ASCII-рисунок, который меняется вместе с состоянием агента." },
  extensions: { title: "Среда", mark: "[&]", description: "Скиллы и подключённые MCP-серверы." },
};
export type LayoutWidget = {
  id: string;
  kind: LayoutWidgetKind;
  children: string[];
  sourceFilter: "all" | "documents" | "web";
};
export type LayoutCustomPanel = { id: string; title: string; root: string; nodes: LayoutWidget[] };
export type SignalArt = { title: string; lines: string[] };
export type OrbitLayout = {
  schemaVersion: 3;
  theme: "graphite" | "phosphor" | "paper";
  density: "compact" | "comfortable" | "spacious";
  ascii: "signal" | "terrain" | "minimal";
  textSize: "small" | "normal" | "large";
  inlineSignal: boolean;
  signalMotion: "still" | "subtle" | "responsive";
  signalGlyphs: "classic" | "sparse" | "terminal";
  signalArt?: SignalArt;
  customPanels: LayoutCustomPanel[];
  navigation?: LayoutNavigationItem[];
  left: LayoutDock;
  right: LayoutDock;
  top?: LayoutDock;
  bottom: LayoutDock;
};
export const defaultLayout: OrbitLayout = {
  schemaVersion: 3,
  theme: "paper",
  density: "comfortable",
  ascii: "signal",
  textSize: "normal",
  inlineSignal: true,
  signalMotion: "responsive",
  signalGlyphs: "classic",
  customPanels: [],
  navigation: defaultNavigation,
  left: { mode: "stack", size: "narrow", panels: [] },
  right: { mode: "tabs", size: "wide", panels: [] },
  bottom: { mode: "stack", size: "regular", panels: [] },
};
export type LayoutVersion = { rev: number; layout: OrbitLayout; label: string };
export type LayoutState = { active: LayoutVersion; canUndo: boolean; canRedo: boolean };
export type LayoutDraft = { id: string; baseRev: number; layout: OrbitLayout; label: string };
export type LayoutComponentDraft = { draft: LayoutDraft; panel: LayoutPanel };

export interface DesktopBridge {
  listChats(): Promise<DesktopChatSummary[]>;
  createChat(): Promise<DesktopChatDetail>;
  getChat(chatId: string): Promise<DesktopChatDetail>;
  setChatPinned(chatId: string, pinned: boolean): Promise<void>;
  attachDocument(chatId: string): Promise<DocumentInfo | null>;
  attachDroppedDocuments(chatId: string, files: File[]): Promise<DroppedDocumentsResult>;
  chooseProjectFolder(chatId: string): Promise<ProjectFolder | null>;
  clearProjectFolder(chatId: string): Promise<void>;
  applyProjectEdit(chatId: string, draftId: string): Promise<void>;
  discardProjectEdit(chatId: string, draftId: string): Promise<void>;
  startRun(chatId: string, input: DesktopRunRequest): Promise<{ runId: string }>;
  retryRun(chatId: string, runId: string, requestId: string): Promise<{ runId: string }>;
  cancelRun(runId: string): Promise<void>;
  runEvents(runId: string, after?: number): Promise<RunRecord[]>;
  onRunEvent(callback: (record: RunRecord) => void): () => void;
  openSource(url: string): Promise<void>;
  extensions(): Promise<ExtensionState>;
  importSkill(): Promise<ExtensionState>;
  previewSkillImport(): Promise<SkillImportPreview | null>;
  applySkillImport(id: string, names: string[]): Promise<ExtensionState>;
  setSkill(name: string, enabled: boolean): Promise<ExtensionState>;
  readSkillScript(name: string, path: string, digest: string): Promise<string>;
  setSkillScript(name: string, path: string, digest: string, approved: boolean): Promise<ExtensionState>;
  deleteSkill(name: string): Promise<ExtensionState>;
  saveMcp(server: McpConfig, credential?: McpCredential | null): Promise<ExtensionState>;
  connectMcpOAuth(id: string, clientId?: string): Promise<ExtensionState>;
  cancelMcpOAuth(id: string): Promise<void>;
  deleteMcp(id: string): Promise<ExtensionState>;
  setMcpTool(id: string, name: string, enabled: boolean): Promise<ExtensionState>;
  layout(): Promise<LayoutState>;
  previewLayoutComponent(kind: LayoutComponentKind): Promise<LayoutComponentDraft>;
  proposeLayout(prompt: string, model: string): Promise<LayoutDraft>;
  cancelLayoutProposal(): Promise<void>;
  applyLayout(id: string): Promise<LayoutState>;
  changeLayout(action: "undo" | "redo" | "reset"): Promise<LayoutState>;
  onLayoutChange(callback: (state: LayoutState) => void): () => void;
  canvasRead?(): Promise<CanvasState>;
  portfolioRefreshList?(): Promise<PortfolioRefreshRule[]>;
  portfolioRefreshSave?(config: PortfolioRefreshConfig): Promise<PortfolioRefreshRule[]>;
  portfolioRefreshRemove?(tabId: string): Promise<PortfolioRefreshRule[]>;
  onPortfolioRefresh?(listener: (event: PortfolioRefreshEvent) => void): () => void;
  canvasPreview?(id: string): Promise<CanvasDraft>;
  canvasApply?(id: string): Promise<CanvasState>;
  canvasChange?(action: "undo" | "redo" | "reset"): Promise<CanvasState>;
  canvasComponent?(kind: LayoutComponentKind): Promise<CanvasDraft>;
  canvasImportBackground?(): Promise<CanvasDraft | null>;
  canvasImage?(assetId: string, draftId?: string): Promise<string>;
  canvasBackgroundStart?(draftId?: string): Promise<string | null>;
  canvasBackgroundFrame?(id: string, input: CanvasFrameInput): Promise<CanvasGlyph[] | null>;
  canvasBackgroundStop?(id: string): Promise<void>;
  canvasMount?(id: string, draftId: string | undefined, bounds: CanvasBounds): Promise<void>;
  canvasResize?(bounds: CanvasBounds): Promise<void>;
  canvasFocus?(): Promise<boolean>;
  canvasUnmount?(): Promise<void>;
  onCanvasChanged?(callback: (state: CanvasState) => void): () => void;
  onCanvasGuestFailed?(callback: (message: string) => void): () => void;
  onSettingsRequest?(callback: () => void): () => void;
}
