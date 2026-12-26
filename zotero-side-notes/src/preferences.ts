import { getPref, resetLayoutPrefs, setPref } from "./prefs";

const CHECKBOXES = [
  ["always-on-top", "alwaysOnTop"],
  ["snap-to-dock", "snapToDock"],
  ["note-link", "enableNoteLinkPopover"],
  ["note-to-ai", "enableNoteToAiSync"],
  ["ai-capture", "enableAiCapture"],
] as const;

const SEGMENTS = [
  ["floating-docked", "floating-float", "floating"],
  ["math-inline", "math-block", "mathDisplayDefault"],
] as const;

/**
 * Invoked directly by Zotero 10's official `<vbox id="zsn-prefpane" onload="...">` hook
 * after `preferences.xhtml` is inserted into the Preferences document.
 */
export function initPreferencesPane(doc: Document): void {
  const root = doc.getElementById("zsn-prefpane");
  if (!root || root.hasAttribute("data-zsn-bound")) return;

  const syncLive = () => (globalThis as any).Zotero?.SideNotes?.syncPrefs?.();
  const refreshers: Array<() => void> = [];

  for (const [id, key] of CHECKBOXES) {
    const input = doc.getElementById("zsn-pref-" + id) as HTMLInputElement | null;
    if (!input) continue;
    refreshers.push(() => {
      input.checked = getPref(key);
    });
    input.addEventListener("change", () => {
      setPref(key, input.checked);
      syncLive();
    });
  }

  for (const [offId, onId, key] of SEGMENTS) {
    const offBtn = doc.getElementById("zsn-pref-" + offId) as HTMLButtonElement | null;
    const onBtn = doc.getElementById("zsn-pref-" + onId) as HTMLButtonElement | null;
    if (!offBtn || !onBtn) continue;
    const updateSeg = () => {
      const enabled = getPref(key);
      offBtn.classList.toggle("zsn-active", !enabled);
      onBtn.classList.toggle("zsn-active", enabled);
      offBtn.setAttribute("aria-checked", String(!enabled));
      onBtn.setAttribute("aria-checked", String(enabled));
    };
    refreshers.push(updateSeg);
    offBtn.addEventListener("click", () => {
      setPref(key, false);
      updateSeg();
      syncLive();
    });
    onBtn.addEventListener("click", () => {
      setPref(key, true);
      updateSeg();
      syncLive();
    });
  }

  const render = () => {
    for (const update of refreshers) update();
  };

  const resetBtn = doc.getElementById("zsn-pref-reset-layout");
  const resetStatus = doc.getElementById("zsn-pref-reset-status");
  resetBtn?.addEventListener("click", () => {
    resetLayoutPrefs();
    render();
    if (resetStatus) resetStatus.textContent = "已恢复默认窗口布局";
    syncLive();
  });

  root.addEventListener("showing", render);
  root.setAttribute("data-zsn-bound", "true");
  render();
}
