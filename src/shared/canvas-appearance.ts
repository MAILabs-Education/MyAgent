import type { CanvasTheme } from "./canvas.js";

const controls = {
  font: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  mono: '"SF Mono", Menlo, Monaco, Consolas, monospace',
  radius: "6px",
  "control-height": "32px",
};

const graphite = {
  bg: "#101310", rail: "#151915", panel: "#181d18", well: "#0c100d", raised: "#202820",
  border: "#343e34", "quiet-border": "#293229", "control-border": "#343e34", ink: "#e8eee1",
  muted: "#a4b09f", accent: "#c3ec9a", "accent-ink": "#152014", "accent-low": "#263822",
  error: "#ffb799", question: "color-mix(in srgb, #263822 55%, #101310)",
};

const palettes: Record<CanvasTheme["preset"], typeof graphite> = {
  graphite,
  phosphor: {
    bg: "#101214", rail: "#17191c", panel: "#1c2023", well: "#0a0d10", raised: "#24292c",
    border: "#3a434c", "quiet-border": "#2c333b", "control-border": "#3a434c", ink: "#f0eee4",
    muted: "#b1b8bf", accent: "#ffcb82", "accent-ink": "#2d2111", "accent-low": "#3a3025",
    error: "#ffc9b2", question: "color-mix(in srgb, #3a3025 55%, #101214)",
  },
  paper: {
    bg: "#fcfbf7", rail: "#eef2ed", panel: "#fffefa", well: "#f3f5ef", raised: "#e5ece5",
    border: "#b9c9bf", "quiet-border": "#dce5dc", "control-border": "#879d94", ink: "#1c302c",
    muted: "#4a6058", accent: "#096554", "accent-ink": "#fbfffc", "accent-low": "#dcece3",
    error: "#9c3e32", question: "#eaf1eb",
  },
};

export function canvasAppearance(theme: CanvasTheme) {
  const colorScheme = theme.preset === "paper" ? "light" as const : "dark" as const;
  if (!theme.colors) return { colorScheme, tokens: { ...palettes[theme.preset], ...controls } };

  const { surface: bg, ink, muted, accent, onAccent } = theme.colors;
  const mix = (weight: number, color = ink) => `color-mix(in srgb, ${bg} ${weight}%, ${color})`;
  const border = mix(76);
  const accentLow = mix(89, accent);
  return {
    colorScheme,
    tokens: {
      bg, rail: mix(94), panel: mix(97), well: mix(95), raised: mix(90),
      border, "quiet-border": mix(87), "control-border": border,
      ink, muted, accent, "accent-ink": onAccent, "accent-low": accentLow, error: ink,
      question: accentLow, ...controls,
    },
  };
}
