import type { EditorBridgeHandle, EditorMountOptions, InsertResult, NoteSelectionOptions, PdfLinkAnnotation } from "../types";
import { buildLinkedNoteSpanHtml, collectSelectedTextSegments } from "./pdfLinkResolver";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { IdempotencyGuard, makeStableKey } from "./bindingPolicy";
import { lookupNote, validNote } from "./noteResolver";
import { sanitizeHtmlForZotero } from "../capture/contentConverter";
import { attachNoteSelectionSync } from "../capture/noteToAiBridge";
import { buildMathNoteHtml } from "../ui/mathCatalog";

const guard = new IdempotencyGuard(1800);
const pending = new Set<string>();
const env = globalThis as any;

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const NON_P_BLOCK_TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "pre", "blockquote", "ul", "ol", "li",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "hr", "section", "article", "header", "footer", "aside", "nav",
  "figure", "figcaption", "dl", "dt", "dd",
]);

interface SimpleHtmlNode {
  kind: "text" | "element";
  tag?: string;
  children?: SimpleHtmlNode[];
}

function parseTopHtmlStructure(html: string): SimpleHtmlNode[] {
  const root: SimpleHtmlNode = { kind: "element", tag: "#root", children: [] };
  const stack: SimpleHtmlNode[] = [root];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    const parent = stack[stack.length - 1]!;
    if (lt === -1) {
      if (html.slice(i).trim()) parent.children!.push({ kind: "text" });
      break;
    }
    if (lt > i && html.slice(i, lt).trim()) {
      parent.children!.push({ kind: "text" });
    }
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const match = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt));
    if (!match) {
      parent.children!.push({ kind: "text" });
      i = lt + 1;
      continue;
    }
    let gt = lt + match[0].length;
    let quote: string | null = null;
    while (gt < html.length) {
      const ch = html[gt]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
      gt++;
    }
    if (gt >= html.length) {
      parent.children!.push({ kind: "text" });
      break;
    }
    const isClosing = Boolean(match[1]);
    const tag = match[2]!.toLowerCase();
    const selfClosing = html[gt - 1] === "/" || VOID_HTML_TAGS.has(tag);
    if (isClosing) {
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.tag === tag) {
          stack.length = k;
          break;
        }
      }
    } else {
      const node: SimpleHtmlNode = { kind: "element", tag, children: [] };
      parent.children!.push(node);
      if (!selfClosing) stack.push(node);
    }
    i = gt + 1;
  }

  return root.children!;
}

function flattenTransparentDivs(nodes: SimpleHtmlNode[]): SimpleHtmlNode[] {
  const out: SimpleHtmlNode[] = [];
  for (const node of nodes) {
    if (node.kind === "element" && node.tag === "div") {
      out.push(...flattenTransparentDivs(node.children || []));
    } else {
      out.push(node);
    }
  }
  return out;
}

/**
 * Ensures HTML sent to Zotero's `insertHTML` (without `pos`) has openable `<p>` edges.
 * When `pos` is omitted, Zotero parses the fragment and builds `Slice(nodes, 1, 1)` to
 * insert at the last ProseMirror caret; non-`<p>` boundary blocks (headings, lists, tables,
 * display math, code blocks, blockquotes, `<hr>`) would otherwise be sliced open or fail.
 */
export function prepareCaretInsertHtml(html: string): string {
  const trimmed = html.trim();
  if (!trimmed) return "";
  const top = parseTopHtmlStructure(trimmed);
  if (!top.length) return trimmed;
  const hasBlockOrDiv = top.some(
    (node) =>
      node.kind === "element" &&
      (node.tag === "p" || node.tag === "div" || NON_P_BLOCK_TAGS.has(node.tag!))
  );
  if (!hasBlockOrDiv) return `<p>${trimmed}</p>`;
  const effective = flattenTransparentDivs(top);
  if (!effective.length) return trimmed;
  const first = effective[0]!;
  const last = effective[effective.length - 1]!;
  const needsLeadingP = first.kind === "element" && NON_P_BLOCK_TAGS.has(first.tag!);
  const needsTrailingP = last.kind === "element" && NON_P_BLOCK_TAGS.has(last.tag!);
  return `${needsLeadingP ? "<p></p>" : ""}${trimmed}${needsTrailingP ? "<p></p>" : ""}`;
}

export class EditorBridge implements EditorBridgeHandle {
  constructor(private readonly onEditorScroll?: () => void) {}

  private editor: any = null;
  private item: any = null;
  private readOnly = false;
  private applyingLink = false;
  private iframeCleanup: CleanupManager | null = null;
  private enhancedIframeWin: Window | null = null;
  private enhancedIframeDoc: Document | null = null;
  private enhancedCallback: EditorMountOptions["onNoteSelectionChange"] | undefined;

  private hideLinksContainer(editor: any) {
    const linksContainer = editor?.querySelector?.("#links-container") as HTMLElement | null;
    if (linksContainer) {
      linksContainer.hidden = true;
      linksContainer.style?.setProperty?.("display", "none", "important");
    }
  }

  setTabID(tabID: string) {
    if (!this.editor) return;
    this.editor.tabID = tabID;
    const inst = this.editor.getCurrentInstance?.();
    if (inst && !inst._destroyed) inst._tabID = tabID;
  }

  async mountNote({
    doc,
    hostEl,
    noteItem,
    tabID,
    readOnly,
    onNoteSelectionChange,
  }: EditorMountOptions) {
    const nextReadOnly = !!readOnly || !noteItem.isEditable();
    const existing = this.editor;
    // Reuse the live <note-editor> in place so Zotero swaps the ProseMirror doc
    // inside the already-loaded iframe without reloading editor.html (zero flicker).
    const sameNote = Boolean(this.item?.id && this.item.id === noteItem.id);
    const canReuse = Boolean(
      existing &&
      existing.parentElement === hostEl &&
      !existing._destroyed &&
      (!sameNote || this.readOnly === nextReadOnly)
    );

    if (canReuse) {
      if (sameNote) {
        this.setTabID(tabID);
        void this.enhanceEditorIframe(existing, onNoteSelectionChange, noteItem.id);
        return;
      }
      this.saveSync();
      const previousInst = existing.getCurrentInstance?.() ?? null;
      this.item = noteItem;
      this.readOnly = nextReadOnly;
      try {
        const targetMode = this.readOnly ? "view" : "edit";
        if (existing.mode !== targetMode) existing.mode = targetMode;
        // Zotero's `set mode(val)` resets #links-container.hidden, so keep it hidden.
        this.hideLinksContainer(existing);
        existing.tabID = tabID;
        existing.item = noteItem;
        void this.enhanceEditorIframe(existing, onNoteSelectionChange, noteItem.id, previousInst);
        return;
      } catch {
        // Fall back to a fresh mount if in-place reuse throws.
      }
    }

    this.unmount();
    const editor = (doc as any).createXULElement("note-editor");
    this.editor = editor;
    this.item = noteItem;
    this.readOnly = nextReadOnly;
    try {
      editor.setAttribute("flex", "1");
      hostEl.appendChild(editor);
      editor.mode = this.readOnly ? "view" : "edit";
      editor.viewMode = "context";
      editor.tabID = tabID;
      editor.item = noteItem;
      this.hideLinksContainer(editor);
      void this.enhanceEditorIframe(editor, onNoteSelectionChange, noteItem.id, null);
    } catch (error) {
      this.unmount();
      throw error;
    }
  }

  private async enhanceEditorIframe(
    editor: any,
    onSelectionChange?: EditorMountOptions["onNoteSelectionChange"],
    expectedItemID?: number,
    previousInst?: any
  ) {
    try {
      if (!editor.getCurrentInstance) return;
      let inst: any;
      for (let i = 0; i < 40 && editor === this.editor; i++) {
        const candidate = editor.getCurrentInstance?.();
        if (
          candidate &&
          candidate !== previousInst &&
          (!expectedItemID || !candidate._item?.id || candidate._item.id === expectedItemID)
        ) {
          inst = candidate;
          break;
        }
        await new Promise((resolve) => env.setTimeout(resolve, 50));
      }
      if (!inst || editor !== this.editor) return;
      if (inst._initPromise) await inst._initPromise;
      if (editor !== this.editor || inst._destroyed || editor.getCurrentInstance() !== inst) return;
      const iframeWin: Window | undefined = inst._iframeWindow;
      const iframeDoc: Document | undefined = iframeWin?.document;
      if (!iframeWin || !iframeDoc) return;
      // A WindowProxy may survive a document replacement.
      if (
        this.iframeCleanup &&
        this.enhancedIframeWin === iframeWin &&
        this.enhancedIframeDoc === iframeDoc &&
        this.enhancedCallback === onSelectionChange
      ) {
        return;
      }
      this.iframeCleanup?.runAll();
      const scope = new CleanupManager();
      this.iframeCleanup = scope;
      this.enhancedIframeWin = iframeWin;
      this.enhancedIframeDoc = iframeDoc;
      this.enhancedCallback = onSelectionChange;

      // The iframe-local rule covers both existing and subsequently recreated buttons,
      // and adds a subtle lossless indicator for linked note summaries.
      const style = iframeDoc.createElement("style");
      style.setAttribute("data-zsn-hide-bn-toggle", "true");
      style.textContent =
        ".bn-toggle-left-pane { display: none !important; }" +
        "span.underline[data-annotation] { text-decoration: underline dotted rgba(0, 122, 255, 0.55); text-underline-offset: 3px; border-radius: 3px; transition: background-color 120ms ease; }" +
        "span.underline[data-annotation]:hover { background-color: rgba(0, 122, 255, 0.08); }";
      scope.addDom(style);
      (iframeDoc.head || iframeDoc.documentElement).appendChild(style);
      const getFrameRect = () => {
        const frame = editor._iframe || editor.querySelector?.("#editor-view, browser, iframe") || editor;
        return frame?.getBoundingClientRect?.() ?? null;
      };
      const guardedSelection = onSelectionChange
        ? (text: string | null, opts?: NoteSelectionOptions) => {
            if (!this.applyingLink) onSelectionChange(text, opts);
          }
        : undefined;
      if (guardedSelection) attachNoteSelectionSync(iframeWin, iframeDoc, scope, guardedSelection, getFrameRect);
      if (this.onEditorScroll) scope.addListener(iframeWin, "scroll", this.onEditorScroll, true);

      // Bind Ctrl+Shift+M / Alt+M inside the editor iframe for instant inline LaTeX right after text
      scope.addListener(
        iframeWin,
        "keydown",
        (ev) => {
          const e = ev as KeyboardEvent;
          if (e.repeat || e.metaKey) return;
          const key = e.key.toLowerCase();
          const isMathShortcut =
            (e.ctrlKey && e.shiftKey && !e.altKey && key === "m") ||
            (e.altKey && !e.ctrlKey && !e.shiftKey && key === "m");
          if (!isMathShortcut) return;
          e.preventDefault();
          e.stopPropagation();
          void this.insertMath();
        },
        true
      );
    } catch {
      // Ignore detached editor frames.
    }
  }

  isReadOnly(): boolean { return this.readOnly; }
  getActiveNoteItem() { return this.item; }
  getActiveNoteStableKey() {
    return this.item ? makeStableKey(this.item.libraryID, this.item.key) : null;
  }
  saveSync() { this.editor?.saveSync?.(); }
  async focus() { this.editor?.getCurrentInstance?.()?.focus?.(); }

  async insertMath(): Promise<boolean> {
    const editor = this.editor;
    if (this.readOnly || !editor?.getCurrentInstance) return false;
    try {
      let inst = editor.getCurrentInstance();
      for (let retry = 0; !inst && retry < 10; retry++) {
        await new Promise(resolve => env.setTimeout(resolve, 50));
        if (editor !== this.editor) return false;
        inst = editor.getCurrentInstance();
      }
      if (!inst) return false;
      if (inst._initPromise) await inst._initPromise;
      if (editor !== this.editor || editor.getCurrentInstance() !== inst ||
          inst._destroyed || inst._readOnly || !this.item.isEditable() ||
          typeof inst._postMessage !== "function") return false;

      if (typeof inst.focus === "function") inst.focus();
      else {
        inst._iframeWindow?.focus?.();
        inst._postMessage({ action: "focus" });
      }
      // Zotero resolves pos before dispatch. Math uses the live selection.
      inst._postMessage({ action: "contextMenuAction", ctxAction: "insertMath", pos: 0 });
      return true;
    } catch {
      return false;
    }
  }

  unmount() {
    this.iframeCleanup?.runAll();
    this.iframeCleanup = null;
    this.enhancedIframeWin = null;
    this.enhancedIframeDoc = null;
    this.enhancedCallback = undefined;
    const editor = this.editor;
    if (!editor) return;
    try { this.saveSync(); } finally {
      this.editor = this.item = null;
      try { editor.destroy?.(); } finally { editor.remove(); }
    }
  }

  async insertHtml(html: string, hash: string, target?: string): Promise<InsertResult> {
    return this.writeHtml(html, target, { kind: "capture", hash });
  }

  async insertMathFormula(latex: string, displayMode: boolean, target?: string): Promise<InsertResult> {
    const html = buildMathNoteHtml(latex, displayMode);
    if (!html) return { ok: false, method: "failed", message: "请输入公式内容" };
    return this.writeHtml(html, target, { kind: "math", displayMode });
  }

  async linkSelectionToPdf(selectedText: string, annotation: PdfLinkAnnotation, target?: string): Promise<InsertResult> {
    const html = buildLinkedNoteSpanHtml(selectedText, annotation);
    if (!html) return { ok: false, method: "failed", message: "请先在笔记中选中要链接的文字" };
    return this.writeHtml(html, target, { kind: "link", selectedText, annotation });
  }

  private async writeHtml(
    html: string, target: string | undefined,
    source:
      | { kind: "capture"; hash: string }
      | { kind: "math"; displayMode: boolean }
      | { kind: "link"; selectedText: string; annotation: PdfLinkAnnotation }
  ): Promise<InsertResult> {
    const key = target || this.getActiveNoteStableKey();
    const fail = (message: string): InsertResult => ({ ok: false, method: "failed", message });
    if (source.kind === "link" && (!key || key !== this.getActiveNoteStableKey())) return fail("编辑器暂不可用");
    if (!key || !html.trim()) return fail("请选择笔记和写入内容");
    if (pending.has(key)) return fail("笔记正在写入，请稍后重试");
    if (source.kind === "capture" && guard.isDuplicate(key, source.hash)) {
      return { ok: false, method: "duplicate-skipped", noteStableKey: key, message: "已跳过重复内容" };
    }
    pending.add(key);
    try {
      const active = key === this.getActiveNoteStableKey();
      const item = active ? this.item : lookupNote(key);
      const editor = this.editor;
      if (!validNote(item) || !item.isEditable() || (active && this.readOnly)) return fail("笔记不可编辑");
      let inst: any;
      if (active && editor?.getCurrentInstance) {
        for (let i = 0; i < 10 && editor === this.editor; i++) {
          inst = editor.getCurrentInstance();
          if (inst || source.kind === "link") break;
          await new Promise(resolve => env.setTimeout(resolve, 50));
        }
      }
      // Only the mounted editor owns the selection being replaced.
      if (!inst && source.kind === "link") return fail("编辑器暂不可用");
      if (active && editor && !inst) return fail("编辑器尚未就绪，请稍后重试");
      // Another native editor (including Better Notes) may own the latest document.
      const mounted = inst;
      const instances = env.Zotero?.Notes?._editorInstances ?? env.Zotero?._editorInstances;
      inst ??= Array.from<any>(instances?.values?.() ?? []).find(entry =>
        (entry._item?.id ?? entry.itemID) === item.id && !entry._destroyed);
      if (inst?._initPromise) await inst._initPromise;
      if (editor !== this.editor || !validNote(item) || !item.isEditable() ||
          (mounted && editor.getCurrentInstance() !== mounted) ||
          (inst?._item?.id && inst._item.id !== item.id)) return fail("目标笔记已变化");
      let method: InsertResult["method"];
      if (inst) {
        if (inst._destroyed || inst._readOnly || typeof inst._postMessage !== "function")
          return fail("编辑器暂不可用");
        if (source.kind === "link") {
          // Link each selected text node individually in reverse order via official `insertHTML`
          // so multi-bullet / multi-paragraph selections preserve every <ul>/<li>/<p>/<strong> intact.
          const iframeWin: any = inst._iframeWindow;
          const iframeDoc: Document | undefined = iframeWin?.document;
          const sel = iframeWin?.getSelection?.() || iframeDoc?.getSelection?.();
          const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
          const segments = range && iframeDoc ? collectSelectedTextSegments(range, iframeDoc) : [];

          if (segments.length >= 2 && iframeWin && iframeDoc && sel && typeof iframeDoc.createRange === "function") {
            this.applyingLink = true;
            try {
              const pmEl = iframeDoc.querySelector?.<HTMLElement>(".ProseMirror");
              try { pmEl?.focus?.(); } catch {}
              try { inst.focus?.(); } catch {}
              let applied = 0;
              for (let i = segments.length - 1; i >= 0; i--) {
                if (editor !== this.editor || inst._destroyed) break;
                const seg = segments[i]!;
                if (seg.node.isConnected === false) continue;
                const len = seg.node.nodeValue?.length ?? 0;
                if (seg.end > len) continue;
                const segHtml = buildLinkedNoteSpanHtml(seg.text, source.annotation);
                if (!segHtml) continue;
                const sub = iframeDoc.createRange();
                sub.setStart(seg.node, seg.start);
                sub.setEnd(seg.node, seg.end);
                sel.removeAllRanges();
                sel.addRange(sub);
                // Synchronously notify ProseMirror DOMObserver so view.state.selection matches `sub`.
                if (typeof iframeWin.Event === "function") {
                  iframeDoc.dispatchEvent(new iframeWin.Event("selectionchange"));
                }
                inst._postMessage({ action: "insertHTML", html: segHtml });
                applied++;
                if (i > 0) {
                  await new Promise((resolve) => env.setTimeout(resolve, 65));
                }
              }
              if (!applied) return fail("未能应用跨段链接，请重新选中文字后重试");
            } finally {
              this.applyingLink = false;
            }
          } else {
            // Single-segment (or headless mock) fast path: 0ms in-place replace via official insertHTML.
            const singleHtml = segments.length === 1
              ? buildLinkedNoteSpanHtml(segments[0]!.text, source.annotation) || html
              : html;
            inst._postMessage({ action: "insertHTML", html: singleHtml });
          }
        } else if (source.kind === "math") {
          // Omit `pos` so formulas insert at the exact ProseMirror caret instead of
          // jumping to paragraph end / note bottom (which `pos: null` does in Zotero 10).
          // Wrap in openable <p> edges because Zotero constructs Slice(nodes, 1, 1).
          const caretHtml = source.displayMode ? `<p></p>${html}<p></p>` : `<p>${html}</p>`;
          inst._postMessage({ action: "insertHTML", html: caretHtml });
        } else {
          // Omit `pos` so AI captures insert at the last ProseMirror caret instead of
          // jumping to the bottom of the note (which `pos: null` does in Zotero 10).
          inst._postMessage({ action: "insertHTML", html: prepareCaretInsertHtml(html) });
        }
        method = "editor-postmessage";
        try { inst.focus?.(); } catch {}
      } else {
        const old = item.getNote();
        // Formula markup is already escaped and must retain its exact TeX delimiters.
        const block = source.kind === "math" ? html : sanitizeHtmlForZotero(html).html.trim();
        if (typeof old !== "string" || !old.trim() || old.includes("\0") ||
            /<[^>]*$/.test(old) || !block)
          return fail("无法安全追加到空白或损坏的笔记");
        const wrapped = /^\s*<div\b[^>]*data-schema-version=/i.test(old);
        if (wrapped && !/<\/div>\s*$/i.test(old)) return fail("笔记结构不完整");
        const next = wrapped ? old.replace(/<\/div>\s*$/i, end => block + end) : old + block;
        item.setNote(next);
        try { await item.saveTx(); } catch (error) {
          if (item.getNote() === next) item.setNote(old);
          throw error;
        }
        method = "item-fallback";
      }
      if (source.kind === "capture") guard.record(key, source.hash);
      const message = source.kind === "capture" ? "已写入笔记"
        : source.kind === "link" ? "已链接原文"
        : source.displayMode ? "已插入块级公式" : "已插入行内公式";
      return { ok: true, method, noteStableKey: key, message };
    } catch (error) {
      return fail("写入失败 " + String(error));
    } finally { pending.delete(key); }
  }
}
