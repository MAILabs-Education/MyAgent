import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { CanvasTab, PortfolioRefreshConfig, PortfolioRefreshEvent, PortfolioRefreshRule } from "../../shared/canvas.js";
import type { ConsoleState } from "./useConsole.js";

type Source = { serverId: string; toolName: string; label: string };
const percent = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });

function sourceKey(source: { serverId: string; toolName: string }) {
  return JSON.stringify([source.serverId, source.toolName]);
}

function matchingRule(saved: PortfolioRefreshRule, event: PortfolioRefreshRule) {
  return saved.stateVersion === event.stateVersion && saved.serverId === event.serverId && saved.toolName === event.toolName &&
    saved.intervalSeconds === event.intervalSeconds && saved.limitPct === event.limitPct && saved.enabled === event.enabled;
}

function RefreshForm({ tab, sources, rule, busy, save, remove }: {
  tab: CanvasTab; sources: Source[]; rule?: PortfolioRefreshRule; busy: boolean;
  save(config: PortfolioRefreshConfig): void; remove(): void;
}) {
  const savedSource = rule ? sourceKey(rule) : "";
  const [source, setSource] = useState(savedSource);
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const availableSource = sources.find(candidate => sourceKey(candidate) === source);
  const retainUnavailableSource = !enabled && source === savedSource && rule;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const selected = availableSource || retainUnavailableSource;
    if (!selected || !form.reportValidity()) return;
    const data = new FormData(form);
    save({
      tabId: tab.id, serverId: selected.serverId, toolName: selected.toolName,
      intervalSeconds: Number(data.get("interval")), limitPct: Number(data.get("limit")), enabled,
    });
  }

  return (
    <form className="settings-form portfolio-refresh-form" onSubmit={submit}>
      <label>Источник MCP
        <select value={source} onChange={event => setSource(event.target.value)} required disabled={busy}>
          <option value="">Выберите инструмент чтения</option>
          {savedSource && !sources.some(candidate => sourceKey(candidate) === savedSource) &&
            <option value={savedSource}>Сохранённый инструмент недоступен</option>}
          {sources.map(candidate => <option key={sourceKey(candidate)} value={sourceKey(candidate)}>{candidate.label}</option>)}
        </select>
      </label>
      <p className="muted">{sources.length
        ? "Инструмент возвращает дату и позиции с эмитентом, бумагой и стоимостью в рублях."
        : "В разделе «MCP-серверы» включите инструмент чтения портфеля."}</p>
      <div className="portfolio-refresh-numbers">
        <label>Интервал, секунд
          <input name="interval" type="number" min={5} max={86_400} step={1} required disabled={busy}
            defaultValue={rule?.intervalSeconds ?? 60} />
        </label>
        <label>Лимит, %
          <input name="limit" type="number" min={0} max={100} step="any" required disabled={busy}
            defaultValue={rule?.limitPct ?? 25} onChange={event => {
              const field = event.currentTarget;
              field.setCustomValidity(field.valueAsNumber === 0 ? "Укажите лимит больше нуля." : "");
            }} />
        </label>
      </div>
      <label className="check"><input type="checkbox" checked={enabled} disabled={busy}
        onChange={event => setEnabled(event.target.checked)} /> Обновлять автоматически</label>
      <div className="settings-actions">
        <button type="submit" className="button primary"
          disabled={busy || (!availableSource && !retainUnavailableSource)}>Сохранить правило</button>
        {rule && <button type="button" className="text-button" disabled={busy} onClick={remove}>Удалить правило</button>}
      </div>
    </form>
  );
}

export function PortfolioRefresh({ state }: { state: ConsoleState }) {
  const { bridge, session } = state;
  const [rules, setRules] = useState<PortfolioRefreshRule[]>();
  const [observed, setObserved] = useState<Record<string, PortfolioRefreshEvent>>({});
  const [tabId, setTabId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const supported = Boolean(bridge?.portfolioRefreshList && bridge.portfolioRefreshSave && bridge.portfolioRefreshRemove);

  useEffect(() => {
    setRules(undefined);
    setObserved({});
    setError(undefined);
    if (!bridge?.portfolioRefreshList || !session?.authenticated) return;
    let active = true;
    const off = bridge.onPortfolioRefresh?.(event => {
      if (active) setObserved(previous => ({ ...previous, [event.rule.tabId]: event }));
    });
    void bridge.portfolioRefreshList().then(result => {
      if (active) setRules(result);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { active = false; off?.(); };
  }, [bridge, session]);

  const tabs = (state.canvas?.design.tabs ?? []).filter(tab =>
    tab.dataKind === "portfolio" && !tab.nativeComponent && !tab.legacyPanel);
  const missing = rules?.filter(rule => !tabs.some(tab => tab.id === rule.tabId)) ?? [];
  const options = [...tabs.map(tab => ({ id: tab.id, title: tab.title })),
    ...missing.map(rule => ({ id: rule.tabId, title: "Недоступный холст" }))];
  const selected = options.find(tab => tab.id === tabId)?.id ?? options[0]?.id;
  const tab = tabs.find(tab => tab.id === selected);
  const saved = rules?.find(rule => rule.tabId === selected);
  const event = saved ? observed[saved.tabId] : undefined;
  const currentEvent = event && saved && matchingRule(saved, event.rule) &&
    (event.rule.lastChecked ?? "") >= (saved.lastChecked ?? "") ? event : undefined;
  const rule = currentEvent?.rule ?? saved;
  const sources = state.extensions.servers.filter(server => server.enabled).flatMap(server =>
    server.tools.filter(tool => tool.enabled && tool.readOnly === true).map(tool => ({
      serverId: server.id, toolName: tool.name, label: `${server.name} · ${tool.name}`,
    })));

  async function change(action: () => Promise<PortfolioRefreshRule[]>) {
    setBusy(true);
    setError(undefined);
    try { setRules(await action()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  function remove() {
    if (selected && bridge?.portfolioRefreshRemove) {
      void change(() => bridge.portfolioRefreshRemove!(selected));
    }
  }

  if (!supported) return <p className="empty-row">Автообновление доступно в приложении Orbit Desktop.</p>;
  if (!session?.authenticated) return <p className="empty-row">Войдите в Orbit, чтобы настроить автообновление.</p>;
  return (
    <section className="settings-section portfolio-refresh">
      <p className="muted">Orbit запрашивает данные MCP, пока приложение запущено. При переходе доли эмитента выше лимита приходит системное уведомление.</p>
      {error && <p className="notice" role="alert">{error}</p>}
      {!rules && !error && <p className="muted" role="status">Загружаю правила…</p>}
      {rules && !options.length && <p className="empty-row">Попросите в чате «Создай холст портфеля с автообновлением из MCP» и примените его.</p>}
      {rules && selected && <>
        <div className="settings-form portfolio-refresh-form">
          <label>Холст портфеля
            <select value={selected} onChange={event => setTabId(event.target.value)} disabled={busy}>
              {options.map(option => <option value={option.id} key={option.id}>{option.title}</option>)}
            </select>
          </label>
        </div>
        {tab ? <RefreshForm key={`${tab.id}-${Boolean(saved)}`} tab={tab} sources={sources} rule={saved} busy={busy || Boolean(state.activity)}
          save={config => {
            if (bridge?.portfolioRefreshSave) void change(() => bridge.portfolioRefreshSave!(config));
          }} remove={remove} />
          : <p className="muted">Холст недоступен. Удалите правило или восстановите холст.</p>}
        {!tab && saved && <button type="button" className="text-button" disabled={busy} onClick={remove}>Удалить правило</button>}
        {rule && <div className="portfolio-refresh-status">
          <p role="status">
            {rule.enabled ? "Автообновление включено" : "Автообновление на паузе"}
            {rule.lastChecked && <> · {rule.lastUpdated === rule.lastChecked ? "обновлено" : "проверено"} <time
              dateTime={rule.lastChecked}>{new Date(rule.lastChecked).toLocaleString("ru-RU")}</time></>}
          </p>
          {rule.lastUpdated && rule.lastUpdated !== rule.lastChecked && <p className="muted">
            Последнее обновление <time dateTime={rule.lastUpdated}>{new Date(rule.lastUpdated).toLocaleString("ru-RU")}</time>
          </p>}
          {rule.error && <p className="notice" role="alert">{rule.error}</p>}
          {currentEvent && currentEvent.alerts.length > 0 && <ul aria-label="Превышения лимита">
            {currentEvent.alerts.map(alert => <li key={alert.issuer}>
              {alert.issuer} · {percent.format(alert.beforePct)}% → {percent.format(alert.afterPct)}% при лимите {percent.format(alert.limitPct)}%
            </li>)}
          </ul>}
        </div>}
      </>}
    </section>
  );
}
