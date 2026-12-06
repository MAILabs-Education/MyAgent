import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { z } from "zod";
import { createClient } from "../../agent/provider.js";
import { defaultNavigation, layoutComponents, layoutNavigationTargets, type LayoutComponentDraft, type LayoutComponentKind, type LayoutPanel, type LayoutState, type OrbitLayout } from "../../shared/desktop.js";
import { createLayoutStore, layoutResponseSchema, MAX_CUSTOM_PANELS, MAX_NAVIGATION_ITEMS } from "./store.js";

type Account = { identity(): Promise<string | null>; accessToken(): Promise<string> };
type Generate = (input: { token: string; model: string; prompt: string; layout: OrbitLayout; signal: AbortSignal }) => Promise<unknown>;
const validModel = /^[A-Za-z0-9._:-]{1,128}$/u;
const cancelled = () => new Error("Создание черновика отменено.");

async function generateLayout({ token, model, prompt, layout, signal }: Parameters<Generate>[0]) {
  const shape = z.toJSONSchema(layoutResponseSchema, { reused: "inline" });
  delete shape.$schema;
  const client = createClient(token);
  const stream = await client.responses.create({
    model,
    instructions: [
      "Compose the presentation of Orbit's desktop workspace. Return one complete layout with schemaVersion 3.",
      "Keep existing values unless the user's request calls for a change.",
      "The left and right docks sit beside the transcript. The top dock is above the transcript and the bottom dock is below it.",
      "The standard Paper layout has no right dock. Tool details and source details are available from the conversation. Add a right dock only when the user explicitly asks for a right-side panel or placement. Preserve any existing custom placements unless asked to change them.",
      "An empty panels array hides its dock. If the current layout omits top, it starts empty.",
      "The dock size adjusts side widths or top and bottom heights. Tabs show one selected panel. Stack shows panels vertically in side docks and horizontally in top and bottom docks.",
      "Each panel may appear at most once across all docks. Keep a panel's reading order unless requested otherwise.",
      "Built-in context panels are trace, sources, extensions, attachments and signal. Keep legacy sessions and settings out of the right dock. The sessions and settings widgets can still be used inside a custom panel when explicitly requested.",
      "The permanent left navigation rail and chat history are independent of the customizable left dock. New Chat (Новый диалог) and Chats (Чаты) are pinned at the top, and Settings (Настройки) and the expand/collapse button at the bottom. Chats toggles the history beside the conversation. Settings opens a dedicated screen. These pinned actions stay outside the navigation array.",
      `The navigation array controls only the middle shortcuts in display order. Keep current entries and their order unless the user asks to change them. Include at most ${MAX_NAVIGATION_ITEMS}. Each entry has a unique target, plain title, and one distinct printable ASCII mark. Orbit adds the brackets around the mark. Do not use the protected marks + : = < > [ ] or the pinned and expand/collapse titles.`,
      `Registered navigation targets: ${layoutNavigationTargets.join(", ")}. Use workspace for a shortcut to the existing project folder controls. A target custom:<id> opens that custom panel and may share its definition with a dock. For changes to left navigation shortcuts, edit navigation and preserve the dock placements, unless the user also asks to rearrange the docks.`,
      "inlineSignal shows the ASCII map with agent state and citation shortcuts in the chat, independently of the optional signal panel.",
      "The ascii style and signalGlyphs choose the built-in drawing and characters. signalMotion controls tilt. The value 'still' disables tilt.",
      "When asked for an original object, set signalArt to a plain title up to 48 characters and 1 to 18 lines of printable ASCII (space through ~), up to 64 characters each. Use at least one visible character. Keep leading and trailing spaces and blank lines.",
      "Copy existing signalArt title and lines exactly for other changes. Set signalArt to null to restore the built-in drawing or when no custom drawing is active or requested.",
      "The textSize sets reading size, density sets spacing, and theme defines the palette.",
      "For a new named panel, add a definition to customPanels and put 'custom:' followed by its id in a dock, a navigation shortcut, or both. Keep at most four custom panels, and reference every definition.",
      "Each definition has a plain title up to 48 characters, a root node id, and up to 24 nodes. IDs start with a lowercase ASCII letter and contain lowercase letters, digits or hyphens, at most 32 characters.",
      "A row or column groups one to four child node IDs. Every node has one parent except the root, all nodes are reachable, and nesting depth is at most eight including the root. Retain existing IDs when editing a panel.",
      "Leaves use empty children. sources accepts the all, documents, or web filter. Set sourceFilter to all on every other node. A custom panel can combine registered views and uses their existing actions and data.",
      `Registered leaves: ${Object.entries(layoutComponents).map(([kind, { title, description }]) => `${kind} (${title}): ${description}`).join(" ")}`,
      "Sign-in, the transcript, the composer, stopping runs, document actions, permissions, application controls, data, and model behavior are protected.",
      "Compose only from the registered widgets and actions. Titles are plain labels. Do not output code, templates, URLs, or permissions.",
    ].join(" "),
    input: [{ role: "user", content: JSON.stringify({ request: prompt, currentLayout: {
      ...layout, navigation: layout.navigation ?? defaultNavigation,
    } }) }],
    text: { format: { type: "json_schema", name: "orbit_layout", schema: shape, strict: true } },
    store: false,
    stream: true,
  }, { signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]) });
  for await (const event of stream) {
    if (event.type === "response.completed") {
      const completed = event.response.output
        .flatMap((item) => item.type === "message" && item.phase !== "commentary" ? item.content : [])
        .filter((part) => part.type === "output_text")
        .map((part) => part.text).join("");
      if (!completed) throw new Error("Модель не предложила вариант оформления.");
      try { return JSON.parse(completed) as unknown; }
      catch { throw new Error("Модель вернула недопустимое описание интерфейса."); }
    }
    if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") break;
  }
  throw new Error("Модель не завершила черновик оформления.");
}

export function createLayoutHandlers(dataDir: string, account: Account, generate: Generate = generateLayout) {
  const store = createLayoutStore(join(dataDir, "layouts"));
  const proposals = new Map<BrowserWindow, AbortController>();
  const ownerId = async () => await account.identity() ?? "signed-out";

  function publish(owner: BrowserWindow, state: LayoutState) {
    if (!owner.isDestroyed()) owner.webContents.send("orbit:layoutChanged", state);
    return state;
  }

  return {
    layout: async () => store.read(await ownerId()),

    async previewLayoutComponent(_owner: BrowserWindow, kind: unknown): Promise<LayoutComponentDraft> {
      if (typeof kind !== "string" || !Object.hasOwn(layoutComponents, kind)) throw new Error("Выберите компонент из библиотеки.");
      const component = kind as LayoutComponentKind;
      const { title } = layoutComponents[component];
      const baseId = `library-${component}`;
      const candidates = Array.from({ length: MAX_CUSTOM_PANELS }, (_, index) => index ? `${baseId}-${index + 1}` : baseId);
      let panel: LayoutPanel = `custom:${baseId}`;
      const id = await ownerId();
      const draft = await store.propose(id, title, async (layout) => {
        const existing = layout.customPanels.find(item => candidates.includes(item.id) && item.root === "view" &&
          item.nodes.length === 1 && item.nodes[0].kind === component && item.nodes[0].sourceFilter === "all");
        const available = existing?.id ?? candidates.find(candidate => !layout.customPanels.some(item => item.id === candidate));
        if (!available || (!existing && layout.customPanels.length >= MAX_CUSTOM_PANELS)) {
          throw new Error("В оформлении уже достигнут лимит четырёх панелей.");
        }
        if (!existing) {
          const tabTitle = component === "sessions" || component === "settings" || layout.right.panels.some(item => item === component)
            ? `${title} · виджет` : title;
          layout.customPanels.push({ id: available, title: tabTitle, root: "view", nodes: [
            { id: "view", kind: component, children: [], sourceFilter: "all" },
          ] });
        }
        panel = `custom:${available}`;
        for (const dock of [layout.left, layout.top, layout.bottom]) {
          if (dock) dock.panels = dock.panels.filter(item => item !== panel);
        }
        if (!layout.right.panels.includes(panel)) layout.right.panels.push(panel);
        layout.right.mode = "tabs";
        return layout;
      });
      if (await ownerId() !== id) throw new Error("Аккаунт изменился. Запросите новый черновик.");
      return { draft, panel };
    },

    async proposeLayout(owner: BrowserWindow, prompt: unknown, model: unknown) {
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 2000 ||
          typeof model !== "string" || !validModel.test(model)) {
        throw new Error("Укажите описание оформления и выберите доступную модель.");
      }
      if (proposals.has(owner)) throw new Error("Черновик оформления уже создаётся.");
      const controller = new AbortController();
      proposals.set(owner, controller);
      const { signal } = controller;
      try {
        const id = await account.identity();
        signal.throwIfAborted();
        if (!id) throw new Error("Войдите в ChatGPT, чтобы запросить оформление у агента.");
        const token = await account.accessToken();
        signal.throwIfAborted();
        const request = prompt.trim();
        const draft = await store.propose(id, request, async (layout) => {
          signal.throwIfAborted();
          if (await account.identity() !== id) throw new Error("Аккаунт изменился. Запросите новый черновик.");
          signal.throwIfAborted();
          try {
            const result = await generate({ token, model, prompt: request, layout, signal });
            signal.throwIfAborted();
            return result;
          } catch {
            signal.throwIfAborted();
            throw new Error("Не удалось получить черновик оформления. Проверьте подключение и повторите.");
          }
        });
        signal.throwIfAborted();
        if (await account.identity() !== id) throw new Error("Аккаунт изменился. Запросите новый черновик.");
        signal.throwIfAborted();
        return draft;
      } finally { proposals.delete(owner); }
    },

    cancelLayoutProposal(owner: BrowserWindow) { proposals.get(owner)?.abort(cancelled()); },
    cancelAllProposals() { for (const controller of proposals.values()) controller.abort(cancelled()); },

    async applyLayout(owner: BrowserWindow, id: unknown) {
      if (typeof id !== "string" || id.length !== 36) throw new Error("Выберите черновик для применения.");
      return publish(owner, await store.apply(await ownerId(), id));
    },

    async changeLayout(owner: BrowserWindow, action: unknown) {
      if (action !== "undo" && action !== "redo" && action !== "reset") throw new Error("Неизвестное действие оформления.");
      return publish(owner, await store.change(await ownerId(), action));
    },
  };
}
