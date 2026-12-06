import assert from "node:assert/strict";
import test from "node:test";
import { canvasAppearance } from "../src/shared/canvas-appearance.js";

test("Orbit resolves Paper to the light workspace palette used in generated widgets", () => {
  const { colorScheme, tokens } = canvasAppearance({ preset: "paper" });
  assert.equal(colorScheme, "light");
  assert.equal(tokens.bg, "#fcfbf7");
  assert.equal(tokens.panel, "#fffefa");
  assert.equal(tokens.ink, "#1c302c");
  assert.equal(tokens.accent, "#096554");
  assert.equal(tokens.radius, "6px");
  assert.match(tokens.mono, /Menlo/);
});

test("Orbit uses the active custom colors and derives matching surfaces", () => {
  const { colorScheme, tokens } = canvasAppearance({
    preset: "graphite", colors: { surface: "#151023", ink: "#f8f2ff", muted: "#d0bae2", accent: "#ebbdf0", onAccent: "#151023" },
  });
  assert.equal(colorScheme, "dark");
  assert.equal(tokens.bg, "#151023");
  assert.equal(tokens.ink, "#f8f2ff");
  assert.equal(tokens.muted, "#d0bae2");
  assert.equal(tokens["accent-ink"], "#151023");
  assert.equal(tokens.panel, "color-mix(in srgb, #151023 97%, #f8f2ff)");
  assert.equal(tokens.question, "color-mix(in srgb, #151023 89%, #ebbdf0)");
});
