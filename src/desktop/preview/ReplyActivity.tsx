import { useEffect, useState } from "react";
import "./reply-activity.css";

type ReplyPhase = "thinking" | "tool" | "writing";
type ReplyMotion = "still" | "subtle" | "responsive";

const glyphs = {
  thinking: [".", ".", "."],
  tool: [">", ">", ">"],
  writing: ["-", "-", "_"],
} satisfies Record<ReplyPhase, readonly string[]>;

const motionPreference = "(prefers-reduced-motion: reduce)";
const windowIsActive = () => document.visibilityState === "visible" && document.hasFocus();

export function ReplyActivity({ phase, label, motion }: { phase: ReplyPhase; label: string; motion: ReplyMotion }) {
  const [active, setActive] = useState(windowIsActive);
  const [reduced, setReduced] = useState(() => window.matchMedia(motionPreference).matches);

  useEffect(() => {
    const preference = window.matchMedia(motionPreference);
    const updatePreference = () => setReduced(preference.matches);
    const updateActivity = () => setActive(windowIsActive());
    const blur = () => setActive(false);
    updatePreference();
    updateActivity();
    preference.addEventListener("change", updatePreference);
    window.addEventListener("focus", updateActivity);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", updateActivity);
    return () => {
      preference.removeEventListener("change", updatePreference);
      window.removeEventListener("focus", updateActivity);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", updateActivity);
    };
  }, []);

  const playback = motion === "still" || reduced ? "still" : active ? "running" : "paused";

  return (
    <p className="reply-activity" data-testid="reply-activity" data-phase={phase}
      data-motion={playback} data-motion-profile={motion} role="status" aria-live="polite" aria-atomic="true">
      <span className="reply-activity-mark" aria-hidden="true">
        [<span className="reply-activity-beats">{glyphs[phase].map((glyph, position) =>
          <span key={position} className="reply-activity-glyph">{glyph}</span>)}</span>]
      </span>
      <span className="reply-activity-label" title={label}>{label}</span>
    </p>
  );
}
