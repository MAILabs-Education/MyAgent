import { useEffect, useId, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

export function WorkspaceScreen({ title, mark, onBack, actions, children }: {
  title: string;
  mark: string;
  onBack(): void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [title]);

  return (
    <section className="workspace-screen" role="region" aria-labelledby={headingId}>
      <header className="workspace-screen-header">
        <div className="workspace-screen-header-inner">
          <div className="workspace-screen-title">
            <span className="mono literal" aria-hidden="true">[{mark}]</span>
            <h1 id={headingId} tabIndex={-1} ref={heading}>{title}</h1>
          </div>
          <div className="workspace-screen-actions">
            {actions}
            <button type="button" className="button" onClick={onBack}>
              <span className="mono literal" aria-hidden="true">[&lt;]</span> К диалогу
            </button>
          </div>
        </div>
      </header>
      <div className="workspace-screen-body">
        <div className="workspace-screen-content">{children}</div>
      </div>
    </section>
  );
}

const settingsSections = [
  { id: "account", label: "ChatGPT" },
  { id: "layout", label: "Оформление" },
  { id: "components", label: "Библиотека компонентов" },
  { id: "skills", label: "Скиллы" },
  { id: "mcp", label: "MCP-серверы" },
  { id: "portfolio", label: "Автообновление" },
] as const;
export type SettingsSection = typeof settingsSections[number]["id"];

export function SettingsScreen({ section, onSection, onBack, actions, children }: {
  section: SettingsSection;
  onSection(section: SettingsSection): void;
  onBack(): void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const tabId = (section: SettingsSection) => `${id}-tab-${section}`;
  const panelId = (section: SettingsSection) => `${id}-panel-${section}`;

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = settingsSections.length;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = (index + count - 1) % count; break;
      case "ArrowRight": next = (index + 1) % count; break;
      case "Home": next = 0; break;
      case "End": next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    const target = settingsSections[next].id;
    onSection(target);
    document.getElementById(tabId(target))?.focus();
  }

  return (
    <WorkspaceScreen title="Настройки" mark="=" onBack={onBack} actions={actions}>
      <div className="workspace-settings-tabs" role="tablist" aria-label="Разделы настроек">
        {settingsSections.map(({ id: key, label }, index) => (
          <button type="button" key={key} className="workspace-settings-tab" role="tab" id={tabId(key)}
            aria-selected={key === section} aria-controls={panelId(key)} tabIndex={key === section ? 0 : -1}
            onClick={() => onSection(key)} onKeyDown={event => navigate(event, index)}>{label}</button>
        ))}
      </div>
      {settingsSections.map(({ id: key }) => (
        <div key={key} className="workspace-settings-panel" role="tabpanel" id={panelId(key)}
          aria-labelledby={tabId(key)} hidden={key !== section}>{key === section && children}</div>
      ))}
    </WorkspaceScreen>
  );
}
