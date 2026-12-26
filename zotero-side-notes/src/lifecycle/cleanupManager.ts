import type { CleanupHandle } from "../types";

export class CleanupManager implements CleanupHandle {
  private stack: Array<() => void> = [];
  private closed = false;

  add(fn: () => void, label = "cleanup") {
    const safe = () => {
      try { fn(); } catch (error) {
        try { (globalThis as any).Zotero?.logError?.(error, label); } catch {}
      }
    };
    if (this.closed) safe();
    else this.stack.push(safe);
  }

  addDom(el?: Element | null, label?: string) {
    if (el) this.add(() => el.remove(), label);
  }

  addListener(target: EventTarget, event: string, handler: EventListenerOrEventListenerObject,
              options?: boolean | AddEventListenerOptions) {
    // Normalize boolean capture flag to an options object for cross-runtime compatibility
    // (Node <=24 EventTarget fails to detach listeners when boolean `true` is passed).
    const normalized = typeof options === "boolean" ? { capture: options } : options;
    target.addEventListener(event, handler, normalized);
    this.add(() => target.removeEventListener(event, handler, normalized));
  }

  addObserver(observer: { disconnect(): void }, label?: string) {
    this.add(() => observer.disconnect(), label);
  }

  runAll() {
    this.closed = true;
    while (this.stack.length) this.stack.pop()!();
  }

  size() { return this.stack.length; }
}
