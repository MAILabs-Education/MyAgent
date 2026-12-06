import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { CanvasChatState, CanvasDesign, PortfolioLimitAlert, PortfolioRefreshConfig, PortfolioRefreshEvent, PortfolioRefreshRule, PortfolioRefreshSource } from "../../shared/canvas.js";
import { CanvasDataConflict, createCanvasStore } from "../canvas/store.js";

const ruleSchema = z.strictObject({
  tabId: z.string().regex(/^[\da-z:-]{1,64}$/iu),
  serverId: z.string().min(1).max(80),
  toolName: z.string().min(1).max(128),
  intervalSeconds: z.number().int().min(5, "Минимальный интервал обновления составляет 5 секунд.")
    .max(86_400, "Максимальный интервал обновления составляет 24 часа."),
  limitPct: z.number().gt(0, "Лимит должен быть больше 0%.").max(100, "Лимит должен составлять не больше 100%."),
  enabled: z.boolean(),
});

const positionSchema = z.object({
  issuer: z.string().trim().min(1).max(200),
  security: z.string().trim().min(1).max(200),
  valueRub: z.number().nonnegative(),
});
const snapshotSchema = z.object({
  date: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
  positions: z.array(positionSchema).min(1),
});
const storedPortfolioSchema = z.looseObject({
  limitPct: z.number().optional(),
  before: snapshotSchema.optional(),
  after: snapshotSchema.optional(),
});
type Snapshot = z.infer<typeof snapshotSchema>;

type RuleRow = {
  config: string;
  state_version: number;
  last_checked: string | null;
  last_updated: string | null;
  last_snapshot: string | null;
  error: string | null;
};
type Job = { ownerId: string; rule: PortfolioRefreshRule; controller: AbortController; timer?: ReturnType<typeof setTimeout> };

type Options = {
  fetchSnapshot(ownerId: string, rule: PortfolioRefreshConfig, signal: AbortSignal): Promise<unknown>;
  publish(ownerId: string, event: PortfolioRefreshEvent): void;
};

class RefreshError extends Error {
  constructor(message: string, readonly stop = false) { super(message); }
}

function toRule(row: RuleRow): PortfolioRefreshRule {
  return {
    ...JSON.parse(row.config) as PortfolioRefreshConfig,
    stateVersion: row.state_version,
    ...(row.last_checked === null ? {} : { lastChecked: row.last_checked }),
    ...(row.last_updated === null ? {} : { lastUpdated: row.last_updated }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

function weights(snapshot: Snapshot) {
  const amounts = new Map<string, number>();
  let total = 0;
  for (const { issuer, valueRub } of snapshot.positions) {
    total += valueRub;
    amounts.set(issuer, (amounts.get(issuer) ?? 0) + valueRub);
  }
  if (total <= 0 || !Number.isFinite(total)) {
    throw new RefreshError("Сумма позиций портфеля должна быть положительной.");
  }
  return new Map([...amounts].map(([issuer, value]) => [issuer, Number((value / total * 100).toFixed(8))]));
}

function crossings(before: Map<string, number>, after: Map<string, number>, limitPct: number): PortfolioLimitAlert[] {
  const result: PortfolioLimitAlert[] = [];
  for (const [issuer, afterPct] of after) {
    const beforePct = before.get(issuer) ?? 0;
    if (beforePct <= limitPct && afterPct > limitPct) result.push({ issuer, beforePct, afterPct, limitPct });
  }
  return result;
}

export function createPortfolioRefresh(database: string, { fetchSnapshot, publish }: Options) {
  const db = new DatabaseSync(database);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS portfolio_refresh (
      owner TEXT NOT NULL, tab_id TEXT NOT NULL,
      config TEXT NOT NULL CHECK (json_valid(config)), state_version INTEGER NOT NULL,
      last_checked TEXT, last_updated TEXT, last_snapshot TEXT CHECK (last_snapshot IS NULL OR json_valid(last_snapshot)), error TEXT,
      PRIMARY KEY (owner, tab_id)
    ) STRICT;
  `);
  const canvas = createCanvasStore(db);
  const allRows = db.prepare("SELECT * FROM portfolio_refresh WHERE owner = ? ORDER BY rowid");
  const getRow = db.prepare("SELECT * FROM portfolio_refresh WHERE owner = ? AND tab_id = ?");
  const upsert = db.prepare(`
    INSERT INTO portfolio_refresh (owner, tab_id, config, state_version, last_checked, last_updated, last_snapshot)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (owner, tab_id) DO UPDATE SET config = excluded.config, state_version = excluded.state_version,
      last_checked = excluded.last_checked, last_updated = excluded.last_updated, last_snapshot = excluded.last_snapshot, error = NULL
  `);
  const removeRow = db.prepare("DELETE FROM portfolio_refresh WHERE owner = ? AND tab_id = ?");
  const success = db.prepare(`
    UPDATE portfolio_refresh SET last_checked = ?, last_updated = ?, last_snapshot = ?, error = NULL
    WHERE owner = ? AND tab_id = ?
  `);
  const failure = db.prepare("UPDATE portfolio_refresh SET last_checked = ?, error = ? WHERE owner = ? AND tab_id = ?");

  const jobs = new Map<string, Job>();
  const inFlight = new Map<string, Promise<void>>();
  let activeOwner: string | undefined;
  let closing: Promise<void> | undefined;

  function row(ownerId: string, tabId: string) { return getRow.get(ownerId, tabId) as RuleRow | undefined; }
  function list(ownerId: string) { return (allRows.all(ownerId) as RuleRow[]).map(toRule); }

  function getPortfolioTab(ownerId: string, tabId: string, stateVersion?: number): CanvasChatState {
    try {
      const tab = canvas.readTabData(ownerId, tabId);
      if (tab.dataKind === "portfolio") {
        if (stateVersion !== undefined && tab.stateVersion !== stateVersion) {
          throw new RefreshError("Формат данных холста изменился. Сохраните правило обновления заново.", true);
        }
        return tab;
      }
    } catch (reason) {
      if (!(reason instanceof CanvasDataConflict)) throw reason;
    }
    throw new RefreshError("Вкладка недоступна. Выберите применённый холст портфеля.", true);
  }

  function stop(tabId: string) {
    const job = jobs.get(tabId);
    if (!job) return;
    job.controller.abort();
    clearTimeout(job.timer);
    jobs.delete(tabId);
  }

  function suspend(ownerId: string) {
    if (activeOwner !== ownerId) return;
    activeOwner = undefined;
    for (const tabId of jobs.keys()) stop(tabId);
  }

  function emit(job: Job, tabTitle: string, updated: boolean, alerts: PortfolioLimitAlert[]) {
    const saved = row(job.ownerId, job.rule.tabId);
    if (!saved) return;
    try { publish(job.ownerId, { rule: toRule(saved), tabTitle, updated, alerts }); }
    catch { /* Notification delivery must not invalidate committed data. */ }
  }

  async function poll(job: Job): Promise<void> {
    const { ownerId, rule, controller } = job;
    let tabTitle = "Портфель";
    try {
      const tab = getPortfolioTab(ownerId, rule.tabId, rule.stateVersion);
      tabTitle = tab.title;

      const stored = storedPortfolioSchema.safeParse(tab.value ?? {});
      if (!stored.success) throw new RefreshError("Данные холста не соответствуют формату портфеля.", true);

      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
      let payload: unknown;
      try {
        payload = await fetchSnapshot(ownerId, rule, signal);
        signal.throwIfAborted();
      } catch {
        throw new RefreshError("Не удалось получить снимок портфеля через MCP. Проверьте подключение и разрешение инструмента.");
      }
      const received = snapshotSchema.safeParse(payload);
      if (!received.success) {
        throw new RefreshError("MCP вернул данные в другом формате. Ожидается снимок портфеля в рублях.");
      }
      const next = received.data;
      const nextWeights = weights(next);
      const record = row(ownerId, rule.tabId);
      if (!record || controller.signal.aborted) return;
      const current = getPortfolioTab(ownerId, rule.tabId, rule.stateVersion);
      if (current.version !== tab.version) throw new CanvasDataConflict("Данные холста изменились.");
      tabTitle = current.title;
      const previous = record.last_snapshot === null ? null : snapshotSchema.parse(JSON.parse(record.last_snapshot));
      if (previous && Date.parse(next.date) < Date.parse(previous.date)) {
        throw new RefreshError("MCP вернул более ранний снимок. Сохранены последние полученные данные.");
      }
      const snapshot = JSON.stringify(next);
      const duplicate = snapshot === record.last_snapshot && stored.data.limitPct === rule.limitPct &&
        JSON.stringify(stored.data.after) === snapshot;
      const update = duplicate ? undefined : canvas.prepareTabData(ownerId, rule.tabId, rule.stateVersion, tab.version, {
        ...stored.data, limitPct: rule.limitPct, before: previous ?? next, after: next,
      });
      const alerts = previous ? crossings(weights(previous), nextWeights, rule.limitPct) : [];
      const now = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        if (update) canvas.commitTabData(ownerId, update);
        success.run(now, update ? now : record.last_updated, snapshot, ownerId, rule.tabId);
        db.exec("COMMIT");
      } catch (reason) {
        db.exec("ROLLBACK");
        throw reason;
      }
      emit(job, tabTitle, Boolean(update), alerts);
    } catch (reason) {
      if (controller.signal.aborted) return;
      const message = reason instanceof RefreshError ? reason.message :
        reason instanceof CanvasDataConflict ? "Данные холста изменились. Orbit повторит обновление в следующий интервал."
          : "Не удалось сохранить снимок портфеля. Проверьте размер данных.";
      failure.run(new Date().toISOString(), message, ownerId, rule.tabId);
      emit(job, tabTitle, false, []);
      if (reason instanceof RefreshError && reason.stop) stop(rule.tabId);
    }
  }

  function schedule(job: Job, delay: number) {
    job.timer = setTimeout(() => {
      void run(job).catch(() => {
        if (jobs.get(job.rule.tabId) === job) stop(job.rule.tabId);
      });
    }, delay);
  }

  async function run(job: Job) {
    const key = job.ownerId + "\0" + job.rule.tabId;
    await inFlight.get(key)?.catch(() => undefined);
    if (job.controller.signal.aborted) return;
    const pending = poll(job);
    inFlight.set(key, pending);
    try { await pending; }
    finally { inFlight.delete(key); }
    if (!job.controller.signal.aborted) schedule(job, job.rule.intervalSeconds * 1000);
  }

  function start(ownerId: string, rule: PortfolioRefreshRule) {
    stop(rule.tabId);
    if (!rule.enabled) return;
    const job = { ownerId, rule, controller: new AbortController() };
    jobs.set(rule.tabId, job);
    schedule(job, 0);
  }

  function reconcile(ownerId: string, design: CanvasDesign) {
    if (activeOwner !== ownerId) return;
    const versions = new Map(design.tabs.filter(tab => tab.dataKind === "portfolio").map(tab => [tab.id, tab.stateVersion]));
    for (const [tabId, job] of jobs) {
      if (versions.get(tabId) !== job.rule.stateVersion) stop(tabId);
    }
    for (const rule of list(ownerId)) {
      if (rule.enabled && versions.get(rule.tabId) === rule.stateVersion && !jobs.has(rule.tabId)) start(ownerId, rule);
    }
  }

  return {
    list,
    reconcile,
    async applyDraft(ownerId: string, store: ReturnType<typeof createCanvasStore>, id: string,
      readSources: (serverIds: ReadonlySet<string>) => Promise<PortfolioRefreshSource[]>) {
      const pending = store.pendingPortfolioRefresh(ownerId, id);
      if (pending.length) {
        const available = await readSources(new Set(pending.map(rule => rule.serverId)));
        if (pending.some(rule => !available.some(source => source.serverId === rule.serverId &&
            source.toolName === rule.toolName && source.serverName === rule.serverName))) {
          throw new Error("Источник MCP из предпросмотра недоступен. Проверьте подключение и разрешение инструмента.");
        }
      }
      const state = store.apply(ownerId, id, (database, refresh) => {
        // The canvas and its new rules must commit together before any MCP polling starts.
        const insert = database.prepare("INSERT INTO portfolio_refresh (owner, tab_id, config, state_version) VALUES (?, ?, ?, ?)");
        const { tabs } = store.read(ownerId).design;
        for (const { tabId, serverId, toolName, intervalSeconds, limitPct } of refresh) {
          const tab = tabs.find(candidate => candidate.id === tabId && candidate.dataKind === "portfolio");
          if (!tab) throw new Error("В черновике нет указанного холста портфеля.");
          const rule = ruleSchema.parse({ tabId, serverId, toolName, intervalSeconds, limitPct, enabled: true });
          insert.run(ownerId, tabId, JSON.stringify(rule), tab.stateVersion);
        }
      });
      reconcile(ownerId, state.design);
      return state;
    },
    save(ownerId: string, config: PortfolioRefreshConfig) {
      const parsed = ruleSchema.safeParse(config);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Некорректное правило обновления портфеля.");
      const rule = parsed.data;
      const existing = row(ownerId, rule.tabId);
      const stateVersion = !rule.enabled && existing ? existing.state_version : getPortfolioTab(ownerId, rule.tabId).stateVersion;
      const previous = existing && toRule(existing);
      const baseline = previous?.stateVersion === stateVersion && previous.serverId === rule.serverId &&
        previous.toolName === rule.toolName && previous.limitPct === rule.limitPct ? existing : undefined;
      upsert.run(ownerId, rule.tabId, JSON.stringify(rule), stateVersion, baseline?.last_checked ?? null,
        baseline?.last_updated ?? null, baseline?.last_snapshot ?? null);
      const rules = list(ownerId);
      if (activeOwner === ownerId) start(ownerId, rules.find(candidate => candidate.tabId === rule.tabId)!);
      return rules;
    },
    remove(ownerId: string, tabId: string) {
      removeRow.run(ownerId, tabId);
      if (activeOwner === ownerId) stop(tabId);
      return list(ownerId);
    },
    activate(ownerId: string) {
      if (closing || activeOwner === ownerId) return;
      if (activeOwner !== undefined) suspend(activeOwner);
      activeOwner = ownerId;
      for (const rule of list(ownerId)) start(ownerId, rule);
    },
    suspend,
    close() {
      if (activeOwner !== undefined) suspend(activeOwner);
      closing ??= Promise.allSettled(inFlight.values()).then(() => { db.close(); });
      return closing;
    },
  };
}
