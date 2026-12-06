import { useState } from "react";
import type { Ref } from "react";
import type { LayoutNavigationItem, LayoutNavigationTarget } from "../../shared/desktop.js";

type RailButtonProps = {
  label: string;
  mark: string;
  text?: string;
  action?: boolean;
  current?: boolean;
  expanded?: boolean;
  controls?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick(): void;
};

function RailButton({ label, mark, text = label, action, current, expanded, controls, buttonRef, onClick }: RailButtonProps) {
  return (
    <button className="navigation-button" type="button" title={label} aria-label={label} ref={buttonRef}
      aria-current={current ? "true" : undefined} aria-expanded={expanded} aria-controls={controls} data-action={action || undefined} onClick={onClick}>
      <span className="navigation-mark mono" aria-hidden="true">[{mark}]</span>
      <span className="navigation-label">{text}</span>
    </button>
  );
}

export function NavigationRail({ items, active, historyOpen, historyToggle, onNewChat, onChats, onSettings, onNavigate }: {
  items: LayoutNavigationItem[];
  active?: LayoutNavigationTarget | "sessions" | "settings";
  historyOpen: boolean;
  historyToggle: Ref<HTMLButtonElement>;
  onNewChat(): void;
  onChats(): void;
  onSettings(): void;
  onNavigate(target: LayoutNavigationTarget): void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <nav className="navigation-rail" aria-label="Левая навигация" data-expanded={expanded}>
      <div className="navigation-pinned">
        <RailButton label="Новый диалог" mark="+" action onClick={onNewChat} />
        <RailButton label="Чаты" mark=":" current={active === "sessions" && historyOpen} expanded={historyOpen}
          controls="chat-history" buttonRef={historyToggle} onClick={onChats} />
      </div>
      <div className="navigation-items">
        {items.map(({ target, title, mark }) => <RailButton key={target} label={title} mark={mark}
          current={active === target} onClick={() => onNavigate(target)} />)}
      </div>
      <div className="navigation-pinned navigation-bottom">
        <RailButton label="Настройки" mark="=" current={active === "settings"} onClick={onSettings} />
        <RailButton label={expanded ? "Свернуть панель" : "Развернуть панель"} mark={expanded ? "<" : ">"}
          text={expanded ? "Свернуть" : "Развернуть"} expanded={expanded} onClick={() => setExpanded(value => !value)} />
      </div>
    </nav>
  );
}
