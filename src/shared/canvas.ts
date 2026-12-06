import type { LayoutComponentKind, LayoutPanel } from "./desktop.js";

export type CanvasTheme = {
  preset: "paper" | "graphite" | "phosphor";
  colors?: { surface: string; ink: string; muted: string; accent: string; onAccent: string };
};

export type CanvasBackground = { color?: string; assetId?: string; program?: string } | null;

export type CanvasTab = {
  id: string;
  title: string;
  html: string;
  css: string;
  js: string;
  stateVersion: number;
  stateDescription?: string;
  dataKind?: "portfolio";
  legacyPanel?: LayoutPanel;
  nativeComponent?: LayoutComponentKind;
};

export type CanvasDesign = { theme: CanvasTheme; background: CanvasBackground; tabs: CanvasTab[] };
export type CanvasState = { rev: number; design: CanvasDesign; canUndo: boolean; canRedo: boolean };
export type CanvasDraft = { id: string; baseRev: number; design: CanvasDesign; summary: string; portfolioRefresh?: PortfolioRefreshDraft[] };
export type CanvasDraftRef = Pick<CanvasDraft, "id" | "summary">;
export type CanvasWidgetState = { value: unknown; version: number };
export type CanvasChatState = CanvasWidgetState & Pick<CanvasTab, "title" | "stateVersion" | "stateDescription" | "dataKind">;

export type PortfolioRefreshConfig = {
  tabId: string;
  serverId: string;
  toolName: string;
  intervalSeconds: number;
  limitPct: number;
  enabled: boolean;
};
export type PortfolioRefreshSource = Pick<PortfolioRefreshConfig, "serverId" | "toolName"> & { serverName: string };
export type PortfolioRefreshDraft = Omit<PortfolioRefreshConfig, "enabled"> & { serverName: string };
export type PortfolioRefreshRule = PortfolioRefreshConfig & {
  stateVersion: number;
  lastChecked?: string;
  lastUpdated?: string;
  error?: string;
};
export type PortfolioLimitAlert = { issuer: string; beforePct: number; afterPct: number; limitPct: number };
export type PortfolioRefreshEvent = {
  rule: PortfolioRefreshRule;
  tabTitle: string;
  updated: boolean;
  alerts: PortfolioLimitAlert[];
};

export const defaultCanvas: CanvasDesign = { theme: { preset: "paper" }, background: null, tabs: [] };
