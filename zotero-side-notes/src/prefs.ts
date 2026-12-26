import { PREF_BRANCH, type BindingState, type FloatRect } from "./types";
import { PANE_DEFAULT_WIDTH } from "./utils";

const env = globalThis as any;
const DEFAULT_PREFS = {
  width: PANE_DEFAULT_WIDTH,
  collapsed: false,
  bindings: "{}",
  expandedFolder: "",
  folderListHeight: 0,
  floating: false,
  floatX: 84,
  floatY: 72,
  floatWidth: 420,
  floatHeight: 560,
  alwaysOnTop: true,
  snapToDock: true,
  mathDisplayDefault: false,
  enableNoteToAiSync: true,
  enableAiCapture: true,
  enableNoteLinkPopover: true,
};

export function getPref<K extends keyof typeof DEFAULT_PREFS>(name: K): typeof DEFAULT_PREFS[K] {
  const fallback = DEFAULT_PREFS[name];
  try {
    const value = env.Zotero.Prefs.get(PREF_BRANCH + name, true);
    if (typeof value === typeof fallback) return value;
  } catch {}
  return fallback;
}

export function setPref<K extends keyof typeof DEFAULT_PREFS>(name: K, value: typeof DEFAULT_PREFS[K]) {
  env.Zotero.Prefs.set(PREF_BRANCH + name, value, true);
}

export function readFloatRect(): FloatRect {
  return {
    x: getPref("floatX"), y: getPref("floatY"),
    width: getPref("floatWidth"), height: getPref("floatHeight"),
  };
}

export function writeFloatRect(rect: FloatRect) {
  setPref("floatX", rect.x);
  setPref("floatY", rect.y);
  setPref("floatWidth", rect.width);
  setPref("floatHeight", rect.height);
}

export function resetLayoutPrefs() {
  for (const key of ["width", "floating", "floatX", "floatY", "floatWidth", "floatHeight", "folderListHeight"] as const) {
    setPref(key, DEFAULT_PREFS[key]);
  }
}

export function readBindings(): BindingState {
  let data: any;
  try { data = JSON.parse(getPref("bindings")); } catch {}
  const pinned = typeof data?.pinnedNoteStableKey === "string" ? data.pinnedNoteStableKey : null;
  return {
    pinMode: !!pinned && data?.pinMode === true,
    pinnedNoteStableKey: pinned,
    perPaperBindings: Object.fromEntries(Object.entries(data?.perPaperBindings ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"))
  };
}

export function writeBindings(state: BindingState) {
  setPref("bindings", JSON.stringify(state));
}

export function clearAllPrefs() {
  const prefs = env.Services?.prefs;
  if (prefs?.deleteBranch) return prefs.deleteBranch(PREF_BRANCH);
  for (const key of Object.keys(DEFAULT_PREFS)) {
    try { env.Zotero.Prefs.clear(PREF_BRANCH + key, true); } catch {}
  }
}
