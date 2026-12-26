import type { EditorBridgeHandle, EditorMountOptions, InsertResult, NoteSelectionOptions, PdfLinkAnnotation } from "../types";
import { buildLinkedNoteSpanHtml } from "./pdfLinkResolver";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { IdempotencyGuard, makeStableKey } from "./bindingPolicy";
import { lookupNote, validNote } from "./noteResolver";
import { sanitizeHtmlForZotero } from "../capture/contentConverter";
import { attachNoteSelectionSync, linkableNoteSegments } from "../capture/noteToAiBridge";
import { buildMathNoteHtml } from "../ui/mathCatalog";
import { attachMathNodeInteraction, canChangeMathDisplayMode, readMathLatex, replaceMathNodeInDom } from "./mathNodeInteraction";
import { SVG_NS } from "../utils";

const guard = new IdempotencyGuard(1800);
const pending = new Set<string>();
const env = globalThis as any;
let mathTokenSequence = 0;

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
  private enhancedMathCallback?: EditorMountOptions["onOpenMathPalette"];
  private syncToolbarMathBtn?: () => void;
  private mathGeneration = 0;
  private onEditMathFormula?: EditorMountOptions["onEditMathFormula"];
  private activeMathEdit?: {
    token: string;
    generation: number;
    noteKey: string;
    document: Document;
    root: HTMLElement;
    element: Element;
    originalLatex: string;
    originalDisplayMode: boolean;
  };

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
    onOpenMathPalette,
    onEditMathFormula,
  }: EditorMountOptions) {
    const nextReadOnly = !!readOnly || !noteItem.isEditable();
    const existing = this.editor;
    // Reuse the live <note-editor> in place so Zotero swaps the ProseMirror doc
    // inside the already-loaded iframe without reloading editor.html (zero flicker).
    const sameNote = Boolean(this.item?.id && this.item.id === noteItem.id);
    const canReuse = Boolean(
      existing &&
      existing.parentElement === hostEl &&
      !existing._destroyed
    );

    if (canReuse) {
      this.onEditMathFormula = onEditMathFormula;
      if (sameNote && this.readOnly === nextReadOnly) {
        this.item = noteItem;
        this.setTabID(tabID);
        void this.enhanceEditorIframe(existing, onNoteSelectionChange, onOpenMathPalette, noteItem.id);
        return;
      }
      this.cancelMathEdit();
      this.mathGeneration++;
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
        this.syncToolbarMathBtn?.();
        void this.enhanceEditorIframe(existing, onNoteSelectionChange, onOpenMathPalette, noteItem.id,
          sameNote ? undefined : previousInst);
        return;
      } catch {
        // Fall back to a fresh mount if in-place reuse throws.
      }
    }

    this.unmount();
    this.onEditMathFormula = onEditMathFormula;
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
      void this.enhanceEditorIframe(editor, onNoteSelectionChange, onOpenMathPalette, noteItem.id, null);
    } catch (error) {
      this.unmount();
      throw error;
    }
  }

  private async enhanceEditorIframe(
    editor: any,
    onSelectionChange?: EditorMountOptions["onNoteSelectionChange"],
    onOpenMathPalette?: EditorMountOptions["onOpenMathPalette"],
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
        this.enhancedCallback === onSelectionChange &&
        this.enhancedMathCallback === onOpenMathPalette
      ) {
        this.syncToolbarMathBtn?.();
        return;
      }
      this.iframeCleanup?.runAll();
      const scope = new CleanupManager();
      this.iframeCleanup = scope;
      this.enhancedIframeWin = iframeWin;
      this.enhancedIframeDoc = iframeDoc;
      this.enhancedCallback = onSelectionChange;
      this.enhancedMathCallback = onOpenMathPalette;

      // The iframe-local rule covers both existing and subsequently recreated buttons,
      // and adds a subtle lossless indicator for linked note summaries.
      const style = iframeDoc.createElement("style");
      style.setAttribute("data-zsn-hide-bn-toggle", "true");
      style.textContent =
        ".bn-toggle-left-pane { display: none !important; }" +
        "math-inline:not(.ProseMirror-selectednode), math-display:not(.ProseMirror-selectednode) { cursor: pointer; border-radius: 4px; transition: background-color 120ms ease; }" +
        "math-inline:not(.ProseMirror-selectednode):hover, math-display:not(.ProseMirror-selectednode):hover { background-color: rgba(0, 122, 255, 0.08); }" +
        "span.underline[data-annotation] { text-decoration: underline dotted rgba(0, 122, 255, 0.55); text-underline-offset: 3px; border-radius: 3px; transition: background-color 120ms ease; }" +
        "span.underline[data-annotation]:hover { background-color: rgba(0, 122, 255, 0.08); }" +
        `
        :where(.zsn-editor-math-btn) {
          background: transparent; border: 0; display: inline-flex;
          align-items: center; justify-content: center; cursor: pointer;
        }
        .zsn-editor-math-btn[hidden] { display: none !important; }
        .toolbar[role="toolbar"] .middle,
        .toolbar .middle {
          flex-wrap: nowrap !important;
          min-width: 0;
        }
        .toolbar[role="toolbar"] .start,
        .toolbar[role="toolbar"] .end,
        .toolbar .start,
        .toolbar .end {
          flex-shrink: 0;
        }
        @media (max-width: 360px) {
          .toolbar[role="toolbar"],
          .toolbar {
            padding-inline: 2px !important;
            gap: 2px !important;
          }
          .toolbar[role="toolbar"] .middle,
          .toolbar .middle {
            gap: 0px !important;
          }
          .toolbar[role="toolbar"] .toolbar-button,
          .toolbar .toolbar-button {
            min-width: 24px !important;
            width: 26px !important;
            padding-inline: 2px !important;
            margin-inline: 0 !important;
          }
          .toolbar[role="toolbar"] .toolbar-button svg,
          .toolbar .toolbar-button svg {
            width: 18px;
            height: 18px;
          }
        }
        `;
      scope.addDom(style);
      (iframeDoc.head || iframeDoc.documentElement).appendChild(style);
      const getFrameRect = () => {
        const frame = editor._iframe || editor.querySelector?.("#editor-view, browser, iframe") || editor;
        return frame?.getBoundingClientRect?.() ?? null;
      };
      attachMathNodeInteraction({
        iframeWin, iframeDoc, scope, getFrameRect,
        isReadOnly: () => {
          const current = editor.getCurrentInstance?.();
          return this.readOnly || !this.item?.isEditable?.() || current?._iframeWindow?.document !== iframeDoc ||
            (current._item?.id != null && current._item.id !== this.item.id);
        },
        onRequestEdit: (element, latex, displayMode, rect) => {
          const noteKey = this.getActiveNoteStableKey();
          const root = iframeDoc.querySelector<HTMLElement>(".ProseMirror");
          if (!noteKey || !root?.contains(element) || !this.onEditMathFormula) return;
          const token = "math-" + ++mathTokenSequence;
          this.activeMathEdit = {
            token, generation: this.mathGeneration, noteKey, document: iframeDoc, root,
            element, originalLatex: latex, originalDisplayMode: displayMode,
          };
          this.onEditMathFormula({
            token, noteKey, latex, displayMode, canChangeDisplayMode: canChangeMathDisplayMode(element, root),
          }, rect);
        },
      });
      const guardedSelection = onSelectionChange
        ? (text: string | null, opts?: NoteSelectionOptions) => {
            if (!this.applyingLink) onSelectionChange(text, opts);
          }
        : undefined;
      if (guardedSelection) attachNoteSelectionSync(
        iframeWin, iframeDoc, scope, guardedSelection, getFrameRect, editor?.ownerDocument?.defaultView
      );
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

      if (onOpenMathPalette) {
        try {
          let button: HTMLButtonElement | undefined;
          let observer: MutationObserver | undefined;
          let syncingToolbar = false;
          const isVisible = (el: HTMLElement) => {
            if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
            const elStyle = iframeWin.getComputedStyle?.(el);
            return elStyle?.display !== "none" && elStyle?.visibility !== "hidden";
          };
          const bindButton = (btn: HTMLButtonElement) => {
            scope.addDom(btn);
            const consume = (e: Event) => {
              e.preventDefault();
              e.stopPropagation();
            };
            scope.addListener(btn, "mousedown", consume);
            scope.addListener(btn, "click", (e) => {
              consume(e);
              if (this.readOnly) return;
              const rect = btn.getBoundingClientRect();
              const frame = getFrameRect();
              const x = frame?.left ?? 0;
              const y = frame?.top ?? 0;
              onOpenMathPalette({
                left: x + rect.left, right: x + rect.right,
                top: y + rect.top, bottom: y + rect.bottom,
                width: rect.width, height: rect.height,
              } as DOMRect);
            });
            return btn;
          };
          const syncToolbarMathButton = () => {
            if (syncingToolbar || this.iframeCleanup !== scope) return;
            syncingToolbar = true;
            try {
              const toolbar = iframeDoc.querySelector<HTMLElement>(
                '.toolbar[role="toolbar"], .toolbar, .editor-toolbar, [role="toolbar"]'
              );
              observer?.disconnect();
              if (!toolbar) {
                const root = iframeDoc.body || iframeDoc.documentElement;
                if (root) {
                  try { observer?.observe(root, { childList: true, subtree: true }); } catch {}
                }
                return;
              }
              const middle = toolbar.querySelector<HTMLElement>(".middle");
              // Watch only the formatting group and its containers during editing.
              for (const target of new Set([toolbar.parentElement, toolbar, middle].filter(Boolean))) {
                if (target) {
                  try { observer?.observe(target, { childList: true }); } catch {}
                }
              }
              const existing = toolbar.querySelector<HTMLButtonElement>('[data-zsn-editor-math-btn="true"]');
              if (existing && existing !== button) {
                button?.remove();
                button = bindButton(existing);
              }
              if (this.readOnly) {
                if (button) button.hidden = true;
                return;
              }
              if (!button) {
                button = bindButton(iframeDoc.createElement("button"));
                button.type = "button";
                button.className = "toolbar-button zsn-editor-math-btn";
                button.setAttribute("data-zsn-editor-math-btn", "true");
                button.title = "插入行内/块级 LaTeX 公式 (Alt+M / Ctrl+Shift+M)";
                button.setAttribute("aria-label", "插入公式");
                const svg = iframeDoc.createElementNS(SVG_NS, "svg");
                svg.setAttribute("width", "20");
                svg.setAttribute("height", "20");
                svg.setAttribute("viewBox", "0 0 20 20");
                svg.setAttribute("fill", "none");
                svg.setAttribute("aria-hidden", "true");
                const path = iframeDoc.createElementNS(SVG_NS, "path");
                path.setAttribute("d", "M15.2 5.2V3.2H4.8L10.6 10L4.8 16.8H15.2V14.8");
                path.setAttribute("stroke", "currentColor");
                path.setAttribute("stroke-width", "1.45");
                path.setAttribute("stroke-linecap", "round");
                path.setAttribute("stroke-linejoin", "round");
                svg.appendChild(path);
                button.appendChild(svg);
              }
              button.hidden = false;
              if (middle) {
                const middleChildren = Array.from(middle.children).filter(el =>
                  el !== button && isVisible(el as HTMLElement));
                const searchAnchor = middleChildren.length >= 2 ? middleChildren.at(-1) : null;
                if (searchAnchor) {
                  if (button.parentElement !== middle || button.nextElementSibling !== searchAnchor) {
                    searchAnchor.before(button);
                  }
                } else if (button.parentElement !== middle || middle.lastElementChild !== button) {
                  middle.appendChild(button);
                }
              } else {
                const start = toolbar.querySelector<HTMLElement>(".start");
                if (start && isVisible(start)) {
                  if (start.lastElementChild !== button) start.appendChild(button);
                } else if (toolbar.firstElementChild !== button) {
                  toolbar.prepend(button);
                }
              }
            } finally {
              syncingToolbar = false;
            }
          };
          // Prefer the privileged chrome MutationObserver so Gecko XrayWrapper never throws
          // when passing a chrome callback into an unprivileged resource:// iframe constructor.
          const Observer =
            editor?.ownerDocument?.defaultView?.MutationObserver ||
            env.MutationObserver;
          if (typeof Observer === "function") {
            try {
              const created: MutationObserver = new Observer(syncToolbarMathButton);
              observer = created;
              scope.addObserver(created);
            } catch (error) {
              env.Zotero?.logError?.(error);
            }
          }
          this.syncToolbarMathBtn = syncToolbarMathButton;
          scope.add(() => { this.syncToolbarMathBtn = undefined; });
          syncToolbarMathButton();
        } catch (error) {
          env.Zotero?.logError?.(error);
        }
      }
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
    this.cancelMathEdit();
    this.mathGeneration++;
    this.onEditMathFormula = undefined;
    this.iframeCleanup?.runAll();
    this.iframeCleanup = null;
    this.enhancedIframeWin = null;
    this.enhancedIframeDoc = null;
    this.enhancedCallback = undefined;
    this.enhancedMathCallback = undefined;
    this.syncToolbarMathBtn = undefined;
    const editor = this.editor;
    if (!editor) return;
    try { this.saveSync(); } finally {
      this.editor = this.item = null;
      try { editor.destroy?.(); } finally { editor.remove(); }
    }
  }

  cancelMathEdit(token?: string) {
    if (token === undefined || token === this.activeMathEdit?.token) this.activeMathEdit = undefined;
  }

  async replaceMathFormula(token: string, latex: string, displayMode: boolean): Promise<InsertResult> {
    const edit = this.activeMathEdit;
    const stale = (): InsertResult => {
      this.cancelMathEdit(token);
      return { ok: false, method: "failed", message: "原公式已变化或已切换笔记，请重新双击编辑" };
    };
    if (!edit || edit.token !== token) {
      this.cancelMathEdit();
      return stale();
    }
    const { document: doc, element, root, noteKey } = edit;
    const inst = this.editor?.getCurrentInstance?.();
    const win = inst?._iframeWindow;
    const valid = () => this.activeMathEdit === edit && edit.generation === this.mathGeneration &&
      noteKey === this.getActiveNoteStableKey() && !this.readOnly && this.item?.isEditable?.() &&
      inst === this.editor?.getCurrentInstance?.() && !inst?._destroyed && win?.document === doc &&
      (inst._item?.id == null || inst._item.id === this.item.id) &&
      element.isConnected && element.ownerDocument === doc && root.contains(element) &&
      root === doc.querySelector(".ProseMirror") && (element.localName === "math-display") === edit.originalDisplayMode &&
      readMathLatex(element) === edit.originalLatex;
    if (!valid()) return stale();
    inst.focus?.();
    root.focus();
    // Focus handlers may synchronously replace the editor or its NodeViews.
    if (!valid()) return stale();
    const result = replaceMathNodeInDom(doc, win, root, element, latex, displayMode);
    if (!result.ok) return { ok: false, method: "failed", message: result.reason ?? "无法更新公式" };
    this.cancelMathEdit(token);
    return { ok: true, method: "editor-postmessage", noteStableKey: noteKey, message: "已更新公式" };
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
          const segments = range && iframeDoc ? linkableNoteSegments(range, iframeDoc) : null;
          if (segments && !segments.length) return fail("当前选区无可链接的普通文字");
          const single = segments?.length === 1 ? segments[0] : null;
          const exact = single && range.startContainer === single.node && range.endContainer === single.node
            && range.startOffset === single.start && range.endOffset === single.end;
          // Even one surviving segment must be isolated if the range includes protected content.
          if (segments && !exact) {
            if (!iframeDoc?.createRange || !sel?.addRange || !sel.removeAllRanges) {
              return fail("无法定位选区，请重新选中文字后重试");
            }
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
                try {
                  if (typeof iframeDoc.createEvent === "function") {
                    const ev = iframeDoc.createEvent("Event");
                    ev.initEvent("selectionchange", false, false);
                    iframeDoc.dispatchEvent(ev);
                  } else if (typeof iframeWin.Event === "function") {
                    iframeDoc.dispatchEvent(new iframeWin.Event("selectionchange"));
                  }
                } catch { /* Gecko can reject cross-compartment event synthesis. */ }
                inst._postMessage({ action: "insertHTML", html: segHtml });
                applied++;
                await new Promise((resolve) => env.setTimeout(resolve, i > 0 ? 65 : 45));
              }
              if (!applied) return fail("未能应用跨段链接，请重新选中文字后重试");
            } finally {
              this.applyingLink = false;
            }
          } else {
            // Single-segment (or headless mock) fast path: 0ms in-place replace via official insertHTML.
            const singleHtml = single
              ? buildLinkedNoteSpanHtml(single.text, source.annotation) || html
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
