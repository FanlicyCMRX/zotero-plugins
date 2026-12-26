import { CleanupManager } from "../lifecycle/cleanupManager";

export function repairDockOrder(anchorEl: Element, paneEl: Element, splitterEl: Element): number {
  const parent = anchorEl.parentElement;
  if (!parent || paneEl.parentElement !== parent || splitterEl.parentElement !== parent) return 0;

  // Moving the pane would reload the note editor's iframe. Move only its siblings.
  const interlopers: ChildNode[] = [];
  let node = paneEl.nextSibling;
  while (node && node !== anchorEl) {
    if (node !== splitterEl) interlopers.push(node);
    node = node.nextSibling;
  }
  if (!node) return 0; // The anchor precedes the pane.
  for (const sibling of interlopers) paneEl.before(sibling);
  if (paneEl.nextElementSibling !== splitterEl) {
    paneEl.after(splitterEl);
    return interlopers.length + 1;
  }
  return interlopers.length;
}

export function deferUntilFrame(win: any, callback: () => void): () => void {
  if (typeof win.requestAnimationFrame === "function") {
    const id = win.requestAnimationFrame(callback);
    return () => win.cancelAnimationFrame(id);
  }
  const id = setTimeout(callback, 0);
  return () => clearTimeout(id);
}

export function attachDockOrderGuard(win: any, anchorEl: Element, paneEl: Element, splitterEl: Element) {
  const cleanup = new CleanupManager();
  let repairing = false;
  let destroyed = false;
  function repair(): number {
    if (destroyed || repairing) return 0;
    repairing = true;
    try {
      return repairDockOrder(anchorEl, paneEl, splitterEl);
    } finally {
      repairing = false;
    }
  }
  function destroy() {
    destroyed = true;
    cleanup.runAll();
  }
  repair();
  const parent = anchorEl.parentElement;
  if (parent) {
    const observer = new win.MutationObserver(repair);
    cleanup.addObserver(observer);
    try {
      observer.observe(parent, { childList: true });
      cleanup.add(deferUntilFrame(win, repair));
    } catch (error) {
      destroy();
      throw error;
    }
  }
  return { repair, destroy };
}
