import { useId } from "react";
import type { RefObject } from "react";
import type { ToolStep } from "../../shared/contracts.js";
import "./run-trace.css";

const stages = {
  running: { mark: "~", label: "Выполняется" },
  completed: { mark: "+", label: "Готово" },
  failed: { mark: "!", label: "Не завершился успешно" },
} satisfies Record<ToolStep["status"], { mark: string; label: string }>;

export function RunTrace({ tools, current, onShowCurrent, headingRef, label }: {
  tools: ToolStep[];
  current: boolean;
  onShowCurrent(): void;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  label: string;
}) {
  const traceId = useId();
  const running = tools.some(tool => tool.status === "running");
  const failed = tools.some(tool => tool.status === "failed");
  const status = running ? "Вызов выполняется" : failed ? "Не все вызовы успешны" : "Вызовы завершены";
  const stepId = (index: number) => `${traceId}-step-${index}`;

  function showStep(index: number) {
    const details = document.getElementById(stepId(index));
    if (!(details instanceof HTMLDetailsElement)) return;
    details.open = true;
    details.querySelector("summary")?.focus();
  }

  return (
    <div className="trace trace-panel">
      <header className="trace-heading">
        <h3 ref={headingRef} tabIndex={-1}>{label}</h3>
        <span className="trace-count mono"><span>Вызовы</span><strong>{String(tools.length).padStart(2, "0")}</strong></span>
      </header>
      {!current && <button className="trace-return text-button" type="button" onClick={onShowCurrent}>
        <span className="literal mono" aria-hidden="true">[&lt;]</span> К текущему ответу
      </button>}
      <div className="trace-strip mono" role="group" aria-label="Схема вызовов">
        <span aria-hidden="true">&gt;</span>
        {tools.slice(0, 7).map((tool, index) => <span className="trace-link" key={tool.id}>
          <span className="trace-wire" aria-hidden="true">-</span>
          <button type="button" className={`trace-marker trace-stage ${tool.status}`}
            aria-label={`Показать вызов ${tool.tool}`} aria-controls={stepId(index)}
            aria-describedby={`${stepId(index)}-status`} onClick={() => showStep(index)}>
            <span aria-hidden="true">[{stages[tool.status].mark}]</span>
          </button>
        </span>)}
        {tools.length > 7 && <span className="trace-link" aria-hidden="true"><span className="trace-wire">-</span>...</span>}
        <span className="trace-link" aria-hidden="true">
          <span className="trace-wire">--</span>
          <span className={failed ? "trace-stage failed" : ""}>{running ? "_" : failed ? "!" : "|"}</span>
        </span>
        {tools.length > 0 && <span className="trace-route-status">{status}</span>}
      </div>
      {tools.length ? (
        <ol className="trace-list">
          {tools.map((tool, index) => (
            <li key={tool.id}>
              <details id={stepId(index)}>
                <summary>
                  <span className="trace-toggle" aria-hidden="true"><span>&gt;</span><span>-</span></span>
                  <span aria-hidden="true" className={`glyph-status ${tool.status}`}>{stages[tool.status].mark}</span>
                  <span>{tool.tool}</span>
                </summary>
                <p>{tool.summary}</p>
                <small className="mono muted" id={`${stepId(index)}-status`}>{stages[tool.status].label}</small>
              </details>
            </li>
          ))}
        </ol>
      ) : <p className="empty-row">{current ? "Вызовы появятся здесь по мере работы агента." : "В этом ответе агент не вызывал инструменты."}</p>}
    </div>
  );
}
