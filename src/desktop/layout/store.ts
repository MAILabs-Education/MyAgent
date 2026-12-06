import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { defaultLayout, defaultNavigation, layoutComponents, layoutNavigationTargets, type LayoutComponentKind, type LayoutCustomPanel, type LayoutDraft, type LayoutNavigationItem, type LayoutPanel, type LayoutState, type OrbitLayout } from "../../shared/desktop.js";

export { defaultLayout } from "../../shared/desktop.js";

const legacyPanels = ["sessions", "trace", "sources", "extensions"] as const;
const v2Panels = [...legacyPanels, "attachments", "signal"] as const;
const panels = [...v2Panels, "settings"] as const;
export const MAX_CUSTOM_PANELS = 4;
export const MAX_NAVIGATION_ITEMS = 8;
const MAX_PANEL_NODES = 24;
const MAX_CHILDREN = 4;
const MAX_DEPTH = 8;
const appearance = {
  theme: z.enum(["graphite", "phosphor", "paper"]),
  density: z.enum(["compact", "comfortable", "spacious"]),
  ascii: z.enum(["signal", "terrain", "minimal"]),
  textSize: z.enum(["small", "normal", "large"]),
  inlineSignal: z.boolean(),
};
const dockOptions = { mode: z.enum(["tabs", "stack"]), size: z.enum(["narrow", "regular", "wide"]) };
const legacyDockSchema = z.strictObject({ ...dockOptions, panels: z.array(z.enum(v2Panels)).max(v2Panels.length) });
const v2LayoutSchema = z.strictObject({
  schemaVersion: z.enum({ v2: 2 }), ...appearance,
  left: legacyDockSchema, right: legacyDockSchema, bottom: legacyDockSchema,
}).refine((layout) => {
  const active = placements(layout);
  return new Set(active).size === active.length;
});

const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u);
const customRef = z.templateLiteral(["custom:", id]);
const dockSchema = z.strictObject({
  ...dockOptions,
  panels: z.array(z.union([z.enum(panels), customRef])).max(panels.length + MAX_CUSTOM_PANELS),
});
const widgetSchema = z.strictObject({
  id,
  kind: z.enum(["row", "column", ...Object.keys(layoutComponents) as LayoutComponentKind[]]),
  children: z.array(id).max(MAX_CHILDREN),
  sourceFilter: z.enum(["all", "documents", "web"]),
});
const plainTitle = z.string().refine((title) => title.length <= 96 && [...title].length <= 48 &&
  title.isWellFormed() && title.trim().length > 0 && !/[\p{Cc}\p{Cf}<>]/u.test(title));
const customPanelSchema = z.strictObject({
  id,
  title: plainTitle,
  root: id,
  nodes: z.array(widgetSchema).min(1).max(MAX_PANEL_NODES),
});
const signalArtSchema = z.strictObject({
  title: plainTitle,
  lines: z.array(z.string().max(64).regex(/^[ -~]*$/u)).min(1).max(18)
    .refine((lines) => lines.some((line) => line.trim().length > 0)),
});
const normalizedNavigationTitle = (title: string) => title.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const fixedNavigationTitles = new Set([
  "новый диалог", "чаты", "настройки", "развернуть", "свернуть", "развернуть панель", "свернуть панель",
]);
const fixedNavigationMarks = new Set(["+", ":", "=", "<", ">", "[", "]"]);
const navigationItemSchema = z.strictObject({
  title: plainTitle.refine(title => !fixedNavigationTitles.has(normalizedNavigationTitle(title))),
  mark: z.string().length(1).regex(/^[!-~]$/u).refine(mark => !fixedNavigationMarks.has(mark)),
  target: z.union([z.enum(layoutNavigationTargets), customRef]),
});

function placements({ left, right, top, bottom }: Pick<OrbitLayout, "left" | "right" | "top" | "bottom">) {
  return [...left.panels, ...right.panels, ...(top?.panels ?? []), ...bottom.panels];
}

function validTree(panel: LayoutCustomPanel) {
  const nodes = new Map(panel.nodes.map((node) => [node.id, node]));
  if (nodes.size !== panel.nodes.length) return false;
  const visited = new Set<string>();

  function visit(id: string, depth: number): boolean {
    const node = nodes.get(id);
    if (!node || depth > MAX_DEPTH || visited.has(id)) return false;
    const group = node.kind === "row" || node.kind === "column";
    if (group !== (node.children.length > 0) || (node.kind !== "sources" && node.sourceFilter !== "all")) return false;
    visited.add(id);
    return node.children.every((child) => visit(child, depth + 1));
  }

  return visit(panel.root, 1) && visited.size === nodes.size;
}

const layoutShape = z.strictObject({
  schemaVersion: z.enum({ v3: 3 }),
  ...appearance,
  left: dockSchema,
  right: dockSchema,
  top: dockSchema.optional(),
  bottom: dockSchema,
  customPanels: z.array(customPanelSchema).max(MAX_CUSTOM_PANELS),
  navigation: z.array(navigationItemSchema).max(MAX_NAVIGATION_ITEMS).optional(),
  signalMotion: z.enum(["still", "subtle", "responsive"]),
  signalGlyphs: z.enum(["classic", "sparse", "terminal"]),
  signalArt: signalArtSchema.nullable().optional(),
});

// Strict model output requires all properties. Older saved layouts can omit these fields.
export const layoutResponseSchema = layoutShape.required({ top: true, signalArt: true, navigation: true });

const validatedLayout = layoutShape.refine((layout) => {
  const active = placements(layout);
  const navigation = layout.navigation ?? [];
  const targets = new Set(navigation.map(({ target }) => target));
  const titles = new Set(navigation.map(({ title }) => normalizedNavigationTitle(title)));
  const marks = new Set(navigation.map(({ mark }) => mark.toLowerCase()));
  const references = new Set([...active, ...targets].filter((panel) => panel.startsWith("custom:")));
  const declared = new Set(layout.customPanels.map((panel) => `custom:${panel.id}`));
  return new Set(active).size === active.length &&
    targets.size === navigation.length && titles.size === navigation.length && marks.size === navigation.length &&
    declared.size === layout.customPanels.length && declared.size === references.size &&
    layout.customPanels.every((panel) => references.has(`custom:${panel.id}`) && validTree(panel));
}, { message: "Docks and navigation require unique entries, and all custom panels must be placed or linked and define complete trees." });

const previousDefaultNavigation: LayoutNavigationItem[] = [
  { title: "Трасса", mark: "~", target: "trace" },
  { title: "Источники", mark: "#", target: "sources" },
  { title: "Компоненты", mark: "*", target: "components" },
];

function normalizeLayout({ signalArt, ...layout }: z.output<typeof layoutShape>): OrbitLayout {
  return {
    ...layout,
    right: { ...layout.right, panels: layout.right.panels.filter(panel => panel !== "sessions" && panel !== "settings") },
    ...(isDeepStrictEqual(layout.navigation, previousDefaultNavigation) ? { navigation: defaultNavigation } : {}),
    ...(signalArt ? { signalArt } : {}),
  };
}

export const layoutSchema = validatedLayout.transform(normalizeLayout);

const legacyLayoutSchema = z.strictObject({
  theme: appearance.theme,
  density: appearance.density,
  ascii: appearance.ascii,
  inspector: z.enum(["left", "right", "bottom"]),
  panels: z.array(z.enum(legacyPanels)).max(legacyPanels.length).refine((value) => new Set(value).size === value.length),
});
const initialLabel = "Исходный вид";
const previousDefaultLayout: OrbitLayout = {
  schemaVersion: 3, theme: "graphite", density: "comfortable", ascii: "signal", textSize: "normal", inlineSignal: true,
  signalMotion: "responsive", signalGlyphs: "classic", customPanels: [],
  left: { mode: "stack", size: "narrow", panels: ["sessions"] },
  right: { mode: "tabs", size: "regular", panels: ["trace", "sources", "extensions"] },
  bottom: { mode: "stack", size: "regular", panels: [] },
};
const previousPaperLayout: OrbitLayout = {
  ...defaultLayout,
  right: { ...defaultLayout.right, panels: ["trace", "sources"] },
};

function migrate({ inspector, panels: previous, ...style }: z.infer<typeof legacyLayoutSchema>): OrbitLayout {
  const sessions: LayoutPanel[] = previous.includes("sessions") ? ["sessions"] : [];
  const panels = previous.filter((panel) => panel !== "sessions");
  const layout: OrbitLayout = {
    ...defaultLayout,
    ...style,
    left: { ...defaultLayout.left, panels: sessions },
    right: { ...previousDefaultLayout.right, panels: [] },
  };
  if (panels.length) {
    layout[inspector] = inspector === "left" && sessions.length
      ? { mode: "stack", size: "regular", panels: [...sessions, ...panels] }
      : { mode: "tabs", size: "regular", panels };
  }
  return layout;
}

const revision = z.number().int().nonnegative();
const storedRecordSchema = z.strictObject({
  rev: revision,
  cursor: revision,
  versions: z.array(z.strictObject({
    label: z.string().max(120), layout: z.union([validatedLayout, v2LayoutSchema, legacyLayoutSchema]),
  })).min(1).max(20),
}).refine((record) => record.cursor < record.versions.length);

type RecordState = { rev: number; cursor: number; versions: { label: string; layout: OrbitLayout }[] };
type InternalDraft = LayoutDraft & { owner: string; createdAt: number };
const fresh = (): RecordState => ({ rev: 0, cursor: 0, versions: [{ label: initialLabel, layout: defaultLayout }] });

function snapshot(record: RecordState): LayoutState {
  const { label, layout } = record.versions[record.cursor];
  return {
    active: { rev: record.rev, label, layout: structuredClone(layout) },
    canUndo: record.cursor > 0,
    canRedo: record.cursor < record.versions.length - 1,
  };
}

export function createLayoutStore(directory: string) {
  const drafts = new Map<string, InternalDraft>();
  const proposing = new Set<string>();
  let queue = Promise.resolve();
  const path = (owner: string) => join(directory, createHash("sha256").update(owner).digest("hex") + ".json");

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function load(owner: string): Promise<RecordState> {
    let text: string;
    try {
      text = await readFile(path(owner), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fresh();
      throw new Error("Не удалось прочитать локальное оформление.");
    }
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return fresh(); }
    const parsed = storedRecordSchema.safeParse(raw);
    if (!parsed.success) return fresh();
    let migrated = false;
    const versions = parsed.data.versions.map(({ label, layout }) => {
      if ("schemaVersion" in layout && layout.schemaVersion === 3) {
        if (label === initialLabel && isDeepStrictEqual(layout, previousDefaultLayout)) {
          migrated = true;
          return { label, layout: defaultLayout };
        }
        const normalized = normalizeLayout(layout);
        const stockPaper = label === initialLabel && isDeepStrictEqual({
          ...normalized, navigation: normalized.navigation ?? defaultNavigation,
        }, previousPaperLayout);
        return { label, layout: stockPaper ? defaultLayout : normalized };
      }
      migrated = true;
      return { label, layout: "schemaVersion" in layout ? normalizeLayout({ ...defaultLayout, ...layout, schemaVersion: 3 }) : migrate(layout) };
    });
    const record = { rev: parsed.data.rev, cursor: parsed.data.cursor, versions };
    if (migrated) await save(owner, record);
    return record;
  }

  async function save(owner: string, record: RecordState): Promise<LayoutState> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const output = path(owner);
    const temporary = output + "." + randomUUID();
    try {
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      await rename(temporary, output);
    } finally {
      await rm(temporary, { force: true });
    }
    return snapshot(record);
  }

  function asDraft(draft: InternalDraft): LayoutDraft {
    return { id: draft.id, baseRev: draft.baseRev, layout: structuredClone(draft.layout), label: draft.label };
  }

  return {
    read: (owner: string) => exclusive(async () => snapshot(await load(owner))),

    async propose(owner: string, label: string, generate: (active: OrbitLayout) => Promise<unknown>) {
      if (proposing.has(owner)) throw new Error("Черновик оформления уже создаётся.");
      proposing.add(owner);
      try {
        const base = snapshot(await exclusive(() => load(owner))).active;
        const parsed = layoutSchema.safeParse(await generate(base.layout));
        if (!parsed.success) throw new Error("Модель вернула недопустимое описание интерфейса.");
        const now = Date.now();
        for (const [id, draft] of drafts) {
          if (now - draft.createdAt > 20 * 60_000) drafts.delete(id);
        }
        while (drafts.size >= 24) drafts.delete(drafts.keys().next().value!);
        const draft = { id: randomUUID(), owner, createdAt: now, baseRev: base.rev, layout: parsed.data, label: label.slice(0, 120) };
        drafts.set(draft.id, draft);
        return asDraft(draft);
      } finally {
        proposing.delete(owner);
      }
    },

    apply: (owner: string, id: string) => exclusive(async () => {
      const draft = drafts.get(id);
      if (!draft || draft.owner !== owner || Date.now() - draft.createdAt > 20 * 60_000) {
        throw new Error("Черновик недоступен. Создайте новый предпросмотр.");
      }
      const record = await load(owner);
      if (record.rev !== draft.baseRev) throw new Error("Черновик устарел. Создайте новый предпросмотр.");
      const validated = layoutSchema.safeParse(draft.layout);
      if (!validated.success) throw new Error("Описание интерфейса недопустимо.");
      const versions = [...record.versions.slice(0, record.cursor + 1), { label: draft.label, layout: validated.data }].slice(-20);
      const next = await save(owner, { rev: record.rev + 1, cursor: versions.length - 1, versions });
      drafts.delete(id);
      return next;
    }),

    change: (owner: string, action: "undo" | "redo" | "reset") => exclusive(async () => {
      const record = await load(owner);
      if (action === "reset") {
        const versions = [...record.versions.slice(0, record.cursor + 1), { label: initialLabel, layout: defaultLayout }].slice(-20);
        return save(owner, { rev: record.rev + 1, cursor: versions.length - 1, versions });
      }
      const cursor = record.cursor + (action === "undo" ? -1 : 1);
      if (cursor < 0 || cursor >= record.versions.length) return snapshot(record);
      return save(owner, { ...record, rev: record.rev + 1, cursor });
    }),
  };
}
