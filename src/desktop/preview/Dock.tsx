import type { KeyboardEvent, ReactNode } from "react";
import { layoutComponents, type LayoutCustomPanel, type LayoutDock, type LayoutPanel } from "../../shared/desktop.js";

export const dockPositions = ["left", "right", "top", "bottom"] as const;
export type DockPosition = typeof dockPositions[number];

const dockNames: Record<DockPosition, string> = {
  left: "Левая панель", right: "Правая панель", top: "Верхняя панель", bottom: "Нижняя панель",
};
export function Dock({ position, dock, preferred, select, contents, customPanels }: {
  position: DockPosition;
  dock?: LayoutDock;
  preferred?: LayoutPanel;
  select(panel: LayoutPanel): void;
  contents: Partial<Record<LayoutPanel, ReactNode>>;
  customPanels: LayoutCustomPanel[];
}) {
  if (!dock) return null;
  const { mode, size } = dock;
  const labels: Partial<Record<LayoutPanel, { mark: string; title: string }>> = { ...layoutComponents };
  for (const { id, title } of customPanels) labels[`custom:${id}`] = { mark: "[::]", title };
  const panels = dock.panels.filter(panel => labels[panel] !== undefined);
  if (!panels.length) return null;

  const active = preferred && panels.includes(preferred) ? preferred : panels[0];
  const tabs = mode === "tabs" && (panels.length > 1 || position === "right");
  const loneSessions = panels.length === 1 && active === "sessions";
  const name = dockNames[position];
  const tabId = (panel: LayoutPanel) => `tab-${position}-${panel}`;

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + panels.length - 1) % panels.length; break;
      case "ArrowRight": next = (index + 1) % panels.length; break;
      case "Home": next = 0; break;
      case "End": next = panels.length - 1; break;
      default: return;
    }
    event.preventDefault();
    select(panels[next]);
    document.getElementById(tabId(panels[next]))?.focus();
  }

  return (
    <aside className="dock" data-dock={position} data-mode={mode} data-size={size} aria-label={name}>
      {tabs && <div className="inspect-tabs" role="tablist" aria-label={name}>
        {panels.map((panel, index) => <button key={panel} type="button" className="inspect-tab"
          role="tab" id={tabId(panel)} aria-controls={`panel-${position}-${panel}`} aria-selected={panel === active}
          tabIndex={panel === active ? 0 : -1} onClick={() => select(panel)} onKeyDown={event => navigate(event, index)}>
          {labels[panel]?.title}
        </button>)}
      </div>}
      <div className="dock-panels">
        {panels.map(panel => {
          const { mark, title } = labels[panel] ?? { mark: "[::]", title: panel };
          const visible = !tabs || active === panel;
          return <section className="dock-panel" key={panel} data-panel={panel} hidden={!visible}
            role={tabs ? "tabpanel" : undefined} id={`panel-${position}-${panel}`}
            aria-labelledby={tabs ? tabId(panel) : !loneSessions ? `heading-${position}-${panel}` : undefined}
            aria-label={!tabs && loneSessions ? title : undefined}
            tabIndex={tabs ? 0 : undefined}>
            {visible && <>
              {!tabs && !loneSessions && <h2 className="dock-panel-heading mono" id={`heading-${position}-${panel}`}><span aria-hidden="true">{mark}</span>{title}</h2>}
              <div className="dock-content">{contents[panel]}</div>
            </>}
          </section>;
        })}
      </div>
    </aside>
  );
}
