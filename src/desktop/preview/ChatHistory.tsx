import { useEffect, useId, useRef, useState } from "react";
import type { DesktopChatSummary } from "../../shared/desktop.js";
import "./chat-history.css";

type ChatHistoryProps = {
  chats: DesktopChatSummary[];
  activeId?: string;
  busy?: boolean;
  hidden?: boolean;
  onOpenChat(id: string): void;
  onPin(id: string, pinned: boolean): void;
  onClose(): void;
};

type HistoryGroup = { key: string; label: string; chats: DesktopChatSummary[] };

const shortDate = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const fullDate = new Intl.DateTimeFormat("ru", { dateStyle: "long" });
const searchable = (text: string) => text.toLocaleLowerCase("ru").replaceAll("ё", "е");

function groupChats(chats: DesktopChatSummary[], query: string): HistoryGroup[] {
  const pinned: HistoryGroup = { key: "pinned", label: "Закреплённые", chats: [] };
  const loose: HistoryGroup = { key: "loose", label: "Без проекта", chats: [] };
  const projects = new Map<string, HistoryGroup>();

  for (const chat of chats) {
    if (query && !searchable(chat.title || "Новый диалог").includes(query) &&
      !searchable(chat.project?.name ?? "").includes(query)) continue;
    if (chat.pinned) {
      pinned.chats.push(chat);
    } else if (chat.project) {
      const { id, name } = chat.project;
      const key = `project:${id}`;
      const group = projects.get(key) ?? { key, label: name, chats: [] };
      group.chats.push(chat);
      projects.set(key, group);
    } else {
      loose.chats.push(chat);
    }
  }

  return [pinned, ...projects.values(), loose].filter(group => group.chats.length);
}

function Group({ group, activeId, busy, open, searching, toggle, onOpenChat, onPin }: {
  group: HistoryGroup;
  activeId?: string;
  busy?: boolean;
  open: boolean;
  searching: boolean;
  toggle(): void;
  onOpenChat(id: string): void;
  onPin(id: string, pinned: boolean, button: HTMLButtonElement): void;
}) {
  const groupId = useId();
  const labelId = `${groupId}-label`;
  const listId = `${groupId}-rows`;

  return (
    <section className="chat-history-group" aria-labelledby={labelId}>
      <h3 className="chat-history-group-heading" id={labelId}>
        {searching ? <span className="chat-history-group-label">{group.label}</span> : (
          <button type="button" className="chat-history-group-toggle" aria-expanded={open} aria-controls={listId}
            title={group.label} onClick={toggle}>
            <span className="chat-history-disclosure mono" aria-hidden="true">{open ? "-" : "+"}</span>
            <span className="chat-history-group-label">{group.label}</span>
          </button>
        )}
      </h3>
      <ul className="chat-history-rows" id={listId} hidden={!open}>
        {group.chats.map(chat => {
          const title = chat.title || "Новый диалог";
          const date = new Date(chat.updatedAt);
          const pinLabel = `${chat.pinned ? "Открепить" : "Закрепить"} чат «${title}»`;
          const current = chat.id === activeId;
          return (
            <li className="chat-history-row" key={chat.id} data-current={current || undefined}>
              <button type="button" className="chat-history-open" aria-current={current ? "page" : undefined}
                aria-label={title} title={title} onClick={() => onOpenChat(chat.id)}>
                <span className="chat-history-title">{title}</span>
              </button>
              {!Number.isNaN(date.getTime()) && (
                <time className="chat-history-date" dateTime={chat.updatedAt} title={fullDate.format(date)}>{shortDate.format(date)}</time>
              )}
              <button type="button" className="chat-history-pin mono" aria-label={pinLabel} title={pinLabel}
                data-chat-pin={chat.id} data-pinned={chat.pinned || undefined} disabled={busy}
                onClick={event => onPin(chat.id, !chat.pinned, event.currentTarget)}>
                <span aria-hidden="true">{chat.pinned ? "[*]" : "[^]"}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function ChatHistory({ chats, activeId, busy, hidden, onOpenChat, onPin, onClose }: ChatHistoryProps) {
  const [query, setQuery] = useState("");
  const [closedGroups, setClosedGroups] = useState<Set<string>>(() => new Set());
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLElement>(null);
  const pendingFocus = useRef<{ id: string; pinned: boolean; previous: HTMLButtonElement }>(null);
  const searchTerm = searchable(query.trim());
  const groups = groupChats(chats, searchTerm);

  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || busy) return;
    pendingFocus.current = null;
    const chat = chats.find(chat => chat.id === pending.id);
    if (!chat || Boolean(chat.pinned) !== pending.pinned || hidden ||
      (document.activeElement !== document.body && document.activeElement !== pending.previous)) return;
    const replacement = list.current?.querySelector<HTMLButtonElement>(`[data-chat-pin="${CSS.escape(pending.id)}"]`);
    if (replacement?.getClientRects().length) replacement.focus();
    else search.current?.focus();
  }, [busy, chats, hidden]);

  function toggleGroup(key: string) {
    setClosedGroups(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <aside id="chat-history" className="chat-history-sidebar" aria-label="История чатов" hidden={hidden}>
      <header className="chat-history-header">
        <h2>Чаты</h2>
        <button type="button" className="chat-history-close mono" aria-label="Скрыть историю чатов" title="Скрыть историю чатов"
          onClick={onClose}><span aria-hidden="true">[&lt;]</span></button>
      </header>
      <label className="chat-history-search">
        <span className="chat-history-search-mark mono" aria-hidden="true">[/]</span>
        <input ref={search} type="search" aria-label="Найти чат" placeholder="Найти чат" value={query}
          autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)} />
      </label>
      <nav className="chat-history-list" aria-label="История диалогов" ref={list} aria-busy={busy || undefined}>
        {groups.length ? groups.map(group => <Group key={group.key} group={group} activeId={activeId} busy={busy}
          searching={Boolean(searchTerm)} open={Boolean(searchTerm) || !closedGroups.has(group.key)}
          toggle={() => toggleGroup(group.key)} onOpenChat={onOpenChat}
          onPin={(id, pinned, previous) => {
            if (document.activeElement === previous) pendingFocus.current = { id, pinned, previous };
            onPin(id, pinned);
          }} />) : (
          <p className="chat-history-empty" role="status">{searchTerm ? "Чаты не найдены." : "Здесь появятся ваши диалоги."}</p>
        )}
      </nav>
    </aside>
  );
}
