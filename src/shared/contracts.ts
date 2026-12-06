export type ModelInfo = { slug: string; displayName: string };
export type DocumentInfo = { id: string; name: string };
export type DocumentSource = { type: "document"; id: string; documentId: string; name: string; location: string; excerpt: string };
export type WebSource = { type: "web"; id: string; url: string; title: string; start: number; end: number };
export type Source = DocumentSource | WebSource;
export type ToolName = "documents.search" | "documents.read" | "web_search" | "orbit.author_interface" | `canvas.${"list" | "read" | "update"}` | `mcp.${string}` | `skills.${string}` | `workspace.${"list" | "search" | "read" | "propose_edit"}`;
export type ToolStep = { id: string; tool: ToolName; summary: string; status: "running" | "completed" | "failed" };
export type AgentEvent =
  | { type: "text.delta"; delta: string }
  | { type: "tool.started"; step: ToolStep }
  | { type: "tool.finished"; step: ToolStep };
export type AgentAnswer = { text: string; sources: Source[] };
export type RunStatus = "running" | "completed" | "cancelled" | "failed";
export type RunEvent = AgentEvent
  | { type: "run.started"; runId: string }
  | { type: "run.finished"; status: Exclude<RunStatus, "running">; message?: ChatMessage; error?: ApiError; canvasTabId?: string };
export type ChatSummary = { id: string; title: string; updatedAt: string };
export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  sources: Source[];
  tools: ToolStep[];
  status?: Exclude<RunStatus, "running">;
};
export type ChatDetail = ChatSummary & {
  documents: DocumentInfo[];
  messages: ChatMessage[];
  activeRunId?: string;
  projectFolder?: ProjectFolder;
  projectEdits?: ProjectEditDraft[];
};
export type ProjectFolder = { name: string };
export type ProjectEditDraft = { id: string; path: string; before: string | null; after: string; startLine: number };
export type RunRequest = { requestId: string; prompt: string; web: boolean; model: string };
export type ApiError = { code: string; message: string };
export type SessionInfo = {
  authenticated: boolean;
  planEnabled: boolean;
  account?: { email?: string; name?: string };
  savedAccounts?: { id: string; email?: string; name?: string }[];
  firstPlanUse?: boolean;
  usageUrl: string;
};
