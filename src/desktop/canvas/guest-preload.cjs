const { contextBridge, ipcRenderer } = require("electron");

const channel = "orbit-widget:";
const maxStateBytes = 64 * 1024;
const loadFailed = "orbit-widget-guest-error";
const guard = () => {
  for (const name of [
    "RTCPeerConnection", "webkitRTCPeerConnection", "RTCIceGatherer", "WebTransport",
    "showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker",
  ]) {
    Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
  }
  const stop = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ["copy", "cut", "paste", "dragover", "drop"]) window.addEventListener(type, stop, true);
  window.addEventListener("click", event => {
    if (event.composedPath().some(node => node instanceof HTMLInputElement && node.type === "file")) stop(event);
  }, true);
  window.addEventListener("error", event => {
    const source = event.target?.getAttribute?.("src") || event.filename;
    if (event instanceof ErrorEvent || (typeof source === "string" && source.endsWith("/widget.js"))) {
      document.dispatchEvent(new Event("orbit-widget-guest-error"));
    }
  }, true);
  window.addEventListener("unhandledrejection", () => document.dispatchEvent(new Event("orbit-widget-guest-error")));
  return true;
};

if (process.isMainFrame && contextBridge.executeInMainWorld({ func: guard }) &&
    ipcRenderer.sendSync(channel + "guarded")) {
  let windowStart = 0;
  let calls = 0;
  const invoke = async (method, data) => {
    const now = performance.now();
    if (now - windowStart >= 1000) {
      windowStart = now;
      calls = 0;
    }
    if (calls >= 60) throw new Error("Слишком частые запросы состояния холста.");
    calls += 1;
    return ipcRenderer.invoke(channel + method, data);
  };
  const setState = async update => {
    const expectedVersion = update?.expectedVersion;
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error("Недопустимая версия состояния холста.");
    const json = JSON.stringify(update?.value, (_key, item) => {
      if (item === null || typeof item === "string" || typeof item === "boolean" || Number.isFinite(item)) return item;
      if (typeof item === "object" && (Array.isArray(item) || [null, Object.prototype].includes(Object.getPrototypeOf(item)))) return item;
      throw new Error("Холст принимает только данные JSON.");
    });
    if (typeof json !== "string" || json.length > maxStateBytes) {
      throw new Error("Состояние холста должно занимать до 64 КиБ.");
    }
    return invoke("write", { json, expectedVersion });
  };
  contextBridge.exposeInMainWorld("orbitCanvas", {
    getEnvironment: () => invoke("environment"),
    getState: () => invoke("read"),
    setState,
  });
  document.addEventListener(loadFailed, () => ipcRenderer.send(channel + "script-error"));
  setInterval(() => ipcRenderer.send(channel + "heartbeat"), 500);
}
