import type { CapturePayload, FloatRect, MathEditSession, MathPaletteHandle, PaneViewState, PaperContext } from "../types";
import { attachDockOrderGuard, deferUntilFrame } from "./dockOrderGuard";
import { attachFloatingController, type FloatingControllerHandle } from "./floatingController";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { createPaneView } from "../ui/paneView";
import { createMathPalette } from "../ui/mathPalette";
import type { NoteLinkPopoverHandle, NoteSelectionOptions } from "../types";
import { createNoteLinkPopover } from "../ui/noteLinkPopover";
import { resolvePdfLinkTarget } from "../notes/pdfLinkResolver";
import { getPref, setPref, readBindings, writeBindings, readFloatRect, writeFloatRect } from "../prefs";
import { EditorBridge } from "../notes/editorBridge";
import { listAllLibraryNotes, listNotes, lookupNoteAsync, readerContext } from "../notes/noteResolver";
import { makeStableKey, resolveTargetNote } from "../notes/bindingPolicy";
import { convertToNoteHtml } from "../capture/contentConverter";
import { attachAwesomeGpt } from "../capture/awesomeGptAdapter";
import { attachAiSelectionPopover } from "../capture/aiSelectionPopover";
import { attachNoteContextTray, type NoteContextTrayController } from "../capture/noteToAiBridge";
import { bindShortcuts, captureSelection } from "../capture/selectionCapture";
import { attachReaderToolbarButton, type ReaderToolbarController } from "./readerToolbarButton";
import { clampPaneWidth, HTML_NS, PANE_DEFAULT_WIDTH } from "../utils";

export async function trashNoteByKey(win: any, key: string, actions: {
  warn: (message: string) => void;
  beforeTrash: () => void;
  isClosed: () => boolean;
}) {
  const item = await lookupNoteAsync(key);
  if (actions.isClosed()) return "cancelled";
  if (!item) return "missing";
  if (!item.isEditable?.()) {
    actions.warn("当前文库为只读，无法删除笔记");
    return "cancelled";
  }
  const title = item.getNoteTitle?.() || "未命名笔记";
  const confirmed = (globalThis as any).Services?.prompt?.confirm?.(
    win, "移入回收站", `确定将笔记「${title}」移入 Zotero 回收站吗？\n（可在 Zotero 回收站中恢复）`
  );
  if (confirmed !== true || actions.isClosed()) return "cancelled";

  actions.beforeTrash();
  const binding = readBindings();
  const pinned = binding.pinnedNoteStableKey === key;
  const pinMode = binding.pinMode;
  if (pinned) {
    binding.pinMode = false;
    binding.pinnedNoteStableKey = null;
  }
  const papers = Object.keys(binding.perPaperBindings)
    .filter(paper => binding.perPaperBindings[paper] === key);
  for (const paper of papers) delete binding.perPaperBindings[paper];
  writeBindings(binding);
  try {
    await (globalThis as any).Zotero.Items.trashTx(item.id);
  } catch (error) {
    const latest = readBindings();
    if (pinned && !latest.pinnedNoteStableKey) {
      latest.pinMode = pinMode;
      latest.pinnedNoteStableKey = key;
    }
    for (const paper of papers) latest.perPaperBindings[paper] ??= key;
    writeBindings(latest);
    throw error;
  }
  return "trashed";
}

export function createWindowController(win: any, rootURI: string) {
  const doc: Document = win.document;
  const z = (globalThis as any).Zotero;
  const anchor = doc.getElementById("tabs-deck") || doc.getElementById("zotero-reader");
  if (!anchor?.parentElement) throw Error("未找到阅读器容器");
  const cleanup = new CleanupManager();
  let noteLinkPopover: NoteLinkPopoverHandle | null = null;
  const bridge = new EditorBridge(() => noteLinkPopover?.hide());
  let toolbarBtn: ReaderToolbarController | null = null;
  let noteContextTray: NoteContextTrayController | null = null;
  let readerFeaturesAttached = false;
  let dockOrderGuard: ReturnType<typeof attachDockOrderGuard>;
  let mathPalette: MathPaletteHandle | null = null;
  let draggingSplitter = false;
  let floatingController: FloatingControllerHandle | undefined;
  let aiCaptureCleanup: CleanupManager | undefined;
  let enableAiCapture = getPref("enableAiCapture");
  let enableNoteToAiSync = getPref("enableNoteToAiSync");
  let enableNoteLinkPopover = getPref("enableNoteLinkPopover");
  let snapToDock = getPref("snapToDock");
  let floatRect = readFloatRect();
  let paper: PaperContext | null = null;
  let switching = false;
  let version = 0, closed = false, creating = false;
  const state: PaneViewState = {
    visible: false, collapsed: getPref("collapsed"), width: getPref("width"),
    floating: getPref("floating"), alwaysOnTop: getPref("alwaysOnTop"),
    paperTitle: "", paperStableKey: null, libraryID: null, editable: false, pinMode: false, notes: [], activeNoteStableKey: null,
    hasBetterNotesMain: false, betterNotesMainKey: null,
    expandedFolder: getPref("expandedFolder") || null,
    folderListHeight: getPref("folderListHeight"),
  };
  async function onInsertFormula(latex: string, displayMode: boolean) {
    if (closed || switching) return false;
    const key = state.activeNoteStableKey;
    if (!key) { warn("请先选择或新建笔记"); return false; }
    const result = await bridge.insertMathFormula(latex, displayMode, key);
    if (!result.ok) warn(result.message);
    return result.ok;
  }
  async function onReplaceFormula(token: string, latex: string, displayMode: boolean) {
    if (closed || switching) return false;
    const result = await bridge.replaceMathFormula(token, latex, displayMode);
    if (!result.ok) warn(result.message);
    return result.ok;
  }
  function onCancelMathEdit(token: string) {
    bridge.cancelMathEdit(token);
  }
  async function onInsertNativeBlank() {
    if (closed || switching) return false;
    const ok = await bridge.insertMath();
    if (!ok) warn("请先点击笔记编辑区定位光标后再插入公式");
    return ok;
  }
  let deleting = false;
  async function deleteNote(noteStableKey: string) {
    if (closed || switching || deleting) return;
    const token = version;
    deleting = true;
    try {
      const result = await trashNoteByKey(win, noteStableKey, {
        warn, isClosed: () => closed || switching || token !== version,
        beforeTrash() {
          version++;
          if (bridge.getActiveNoteStableKey() === noteStableKey) {
            noteLinkPopover?.hide();
            mathPalette?.close();
            bridge.unmount();
            noteContextTray?.clear();
            state.activeNoteStableKey = null;
            state.activeNoteEditable = false;
          }
        },
      });
      if (result === "cancelled" || closed) return;
      if (result === "trashed") view.showToast({ level: "success", message: "已移入回收站" });
    } catch (error) {
      warn(error);
    } finally {
      deleting = false;
    }
    await refresh();
  }
  const view = createPaneView(doc, {
    onToggleFloating() { setFloating(!state.floating); },
    onToggleAlwaysOnTop() {
      state.alwaysOnTop = !state.alwaysOnTop;
      setPref("alwaysOnTop", state.alwaysOnTop);
      render();
      view.showToast({ message: state.alwaysOnTop ? "已开启浮窗置顶" : "点击外部将收起浮窗", durationMs: 1500 });
    },
    onToggleCollapse: toggle, onSelectNote: select,
    onCreateChildNote: () => { void createNote(true); },
    onCreateStandaloneNote: () => { void createNote(false); },
    onTogglePinMode() {
      if (switching) return;
      const binding = readBindings();
      if (!state.activeNoteStableKey && !binding.pinMode) return warn("请先选择笔记");
      binding.pinMode = !binding.pinMode;
      binding.pinnedNoteStableKey = binding.pinMode ? state.activeNoteStableKey : null;
      writeBindings(binding);
      refresh();
    },
    onDeleteNote: deleteNote,
    onInsertMath: onOpenMathPalette,
    onCaptureSelection: captureRight,
    onSelectBetterNotesMain() { if (state.betterNotesMainKey) select(state.betterNotesMainKey); },
    onRefreshNotes: refresh,
    async onLoadAllNotes() {
      if (!paper) return state.notes;
      try {
        return await listAllLibraryNotes(
          paper.libraryID,
          paper.targetStableKey,
          state.betterNotesMainKey
        );
      } catch (error) {
        z.logError?.(error);
        return state.notes;
      }
    },
    onSetExpandedFolder(folder) {
      state.expandedFolder = folder;
      setPref("expandedFolder", folder || "");
    },
    onSetFolderListHeight(heightPx) {
      state.folderListHeight = heightPx;
      setPref("folderListHeight", heightPx);
    }
  });
  cleanup.add(view.destroy);
  cleanup.add(() => bridge.unmount());
  function onOpenMathPalette(anchorRect?: DOMRect | null) {
    if (!state.activeNoteStableKey) return warn("请先选择或新建笔记");
    if (bridge.isReadOnly() || bridge.getActiveNoteItem()?.isEditable?.() === false) {
      return warn("当前笔记为只读，无法插入公式");
    }
    ensureMathPalette().toggle(anchorRect);
  }
  function onEditMathFormula(session: MathEditSession, anchorRect?: DOMRect | null) {
    if (closed || switching) return;
    if (!state.activeNoteStableKey || state.activeNoteStableKey !== session.noteKey) {
      bridge.cancelMathEdit(session.token);
      return;
    }
    if (bridge.isReadOnly() || bridge.getActiveNoteItem()?.isEditable?.() === false) {
      bridge.cancelMathEdit(session.token);
      return warn("当前笔记为只读，无法编辑公式");
    }
    ensureMathPalette().openEdit(session, anchorRect);
  }
  function ensureMathPalette() {
    if (!mathPalette) {
      mathPalette = createMathPalette(win, {
        onInsertFormula,
        onReplaceFormula,
        onCancelEdit: onCancelMathEdit,
        onInsertNativeBlank,
      });
      cleanup.add(() => mathPalette?.destroy());
      mathPalette.setDefaultDisplayMode(getPref("mathDisplayDefault"));
    }
    return mathPalette;
  }
  function setFloating(floating: boolean, rect?: FloatRect) {
    state.floating = floating;
    setPref("floating", floating);
    if (rect) floatRect = rect;
    else if (!floating) floatRect = readFloatRect();
    render();
  }
  function ensureReaderFeatures() {
    if (readerFeaturesAttached) return;
    try {
      if (!noteContextTray) {
        noteContextTray = attachNoteContextTray(win);
        cleanup.add(() => noteContextTray?.destroy());
      }
      syncAiCapture();
      readerFeaturesAttached = true;
    } catch (error) {
      // Optional AI integrations must not block note loading.
      z.logError(error);
    }
  }
  function syncAiCapture() {
    if (!enableAiCapture) {
      aiCaptureCleanup?.runAll();
      aiCaptureCleanup = undefined;
    } else if (!aiCaptureCleanup) {
      const scope = new CleanupManager();
      try {
        scope.add(attachAwesomeGpt(win, capture).destroy);
        scope.add(attachAiSelectionPopover(win, capture).destroy);
        aiCaptureCleanup = scope;
      } catch (error) {
        scope.runAll();
        throw error;
      }
    }
  }
  function ensureNoteLinkPopover() {
    if (!noteLinkPopover) {
      noteLinkPopover = createNoteLinkPopover(win);
      cleanup.add(() => noteLinkPopover?.destroy());
    }
    return noteLinkPopover;
  }

  function onNoteSelectionChange(selectedText: string | null, opts?: NoteSelectionOptions) {
    if (closed) return;
    if (enableNoteToAiSync) noteContextTray?.setLiveSelection(selectedText, opts);
    if (switching || opts?.suppressPdfLink || !selectedText || !enableNoteLinkPopover || !paper || !state.activeNoteStableKey ||
        !state.visible || state.collapsed || !opts?.viewportRect ||
        bridge.isReadOnly() || bridge.getActiveNoteItem()?.isEditable?.() === false) {
      noteLinkPopover?.hide();
      return;
    }
    const target = resolvePdfLinkTarget(win, paper);
    if (!target) {
      noteLinkPopover?.hide();
      return;
    }
    const token = version;
    ensureNoteLinkPopover().show(opts.viewportRect, target, async () => {
      if (closed || switching || token !== version || !paper) return;
      const liveTarget = resolvePdfLinkTarget(win, paper);
      if (!liveTarget) return;
      const raw = opts.rawSelectedText || selectedText || "";
      const textToWrap = raw.trim() ? raw : "";
      const key = state.activeNoteStableKey;
      if (!textToWrap || !key) return;
      const res = await bridge.linkSelectionToPdf(textToWrap, liveTarget.annotation, key);
      if (!closed) {
        view.showToast({
          level: res.ok ? "success" : "warn",
          message: res.ok
            ? (liveTarget.mode === "selection"
                ? `已链接到选中原文 (p.${liveTarget.pageLabel})`
                : `已链接到当前 PDF (第 ${liveTarget.pageLabel} 页)`)
            : res.message,
        });
      }
    });
  }

  function syncPrefs() {
    if (closed) return;
    state.floating = getPref("floating");
    state.alwaysOnTop = getPref("alwaysOnTop");
    state.width = getPref("width");
    state.folderListHeight = getPref("folderListHeight");
    floatRect = readFloatRect();
    snapToDock = getPref("snapToDock");
    enableNoteToAiSync = getPref("enableNoteToAiSync");
    if (!enableNoteToAiSync) noteContextTray?.clear();
    enableNoteLinkPopover = getPref("enableNoteLinkPopover");
    if (!enableNoteLinkPopover) noteLinkPopover?.hide();
    enableAiCapture = getPref("enableAiCapture");
    if (readerFeaturesAttached || !enableAiCapture) syncAiCapture();
    mathPalette?.setDefaultDisplayMode(getPref("mathDisplayDefault"));
    render();
  }
  function render() {
    if (!state.visible || state.collapsed) {
      mathPalette?.close();
      noteLinkPopover?.hide();
    }
    view.updateState(state);
    floatingController?.applyVisual();
    toolbarBtn?.sync(state.visible, !state.collapsed);
  }
  function warn(error: unknown) {
    if (!closed) view.showToast({ level: "warn", message: String(error) });
  }
  function toggle() {
    state.collapsed = !state.collapsed;
    setPref("collapsed", state.collapsed);
    view.splitterEl.removeAttribute("state");
    render();
  }
  function select(key: string) {
    if (!paper || switching) return;
    const binding = readBindings();
    if (binding.pinMode) binding.pinnedNoteStableKey = key;
    else binding.perPaperBindings[paper.targetStableKey] = key;
    writeBindings(binding);
    refresh();
  }
  async function createNote(asChild: boolean) {
    if (!paper || switching || creating) return;
    if (asChild && !paper.editable) return;
    creating = true;
    const original = paper;
    try {
      const item = new z.Item("note");
      item.libraryID = original.libraryID;
      if (asChild) item.parentID = original.targetItemID;
      item.setNote("<p></p>");
      await item.saveTx();
      if (!closed && paper?.targetStableKey === original.targetStableKey)
        select(makeStableKey(item.libraryID, item.key));
    } catch (error) { warn(error); } finally { creating = false; }
  }
  async function capture(payload: CapturePayload) {
    if (!paper || closed || switching) return false;
    if (state.collapsed) toggle();
    const key = state.activeNoteStableKey;
    if (!key) { warn("请先选择或新建笔记"); return false; }
    try {
      const converted = convertToNoteHtml(
        { ...payload, paperTitle: paper.paperTitle, targetNoteStableKey: key },
        { includeSourceHeader: false }
      );
      const result = await bridge.insertHtml(converted.html, converted.contentHash, key);
      if (!closed) view.showToast(result.ok && converted.truncated
        ? { message: "已写入笔记（内容过长已安全截断）", level: "warn" }
        : { message: result.message, level: result.ok ? "success" : "warn" });
      return result.ok;
    } catch (error) { warn(error); return false; }
  }
  function captureRight() {
    const payload = captureSelection(doc);
    if (payload) void capture(payload);
    else {
      if (state.collapsed) toggle();
      warn("请先在右侧选择内容");
    }
  }

  function clearPaper() {
    noteLinkPopover?.hide();
    bridge.unmount();
    noteContextTray?.clear();
    paper = null;
    state.visible = state.editable = state.pinMode = state.hasBetterNotesMain = false;
    state.paperTitle = "";
    state.paperStableKey = state.libraryID = null;
    state.notes = [];
    state.activeNoteStableKey = state.betterNotesMainKey = null;
    state.activeNoteEditable = false;
    render();
  }

  async function refresh() {
    if (closed) return;
    const token = ++version;
    try {
      const next = readerContext(win);
      if (!next) return clearPaper();
      // Keep the previous editor mounted until the new target is resolved.
      switching ||= !paper || next.tabID !== paper.tabID ||
        next.attachmentItemID !== paper.attachmentItemID || next.targetStableKey !== paper.targetStableKey;
      if (switching) {
        noteLinkPopover?.hide();
        mathPalette?.close();
      }
      const binding = readBindings();
      const notes = await listNotes(next, binding);
      if (token !== version) return;
      const result = resolveTargetNote(next, notes, binding);
      if (result.staleBindingCleared || (binding.pinMode &&
          !notes.some(n => n.stableKey === binding.pinnedNoteStableKey))) {
        const latest = readBindings();
        const old = latest.perPaperBindings[next.targetStableKey];
        if (old && old === binding.perPaperBindings[next.targetStableKey] &&
            !notes.some(n => n.stableKey === old)) delete latest.perPaperBindings[next.targetStableKey];
        if (latest.pinMode && latest.pinnedNoteStableKey === binding.pinnedNoteStableKey &&
            !notes.some(n => n.stableKey === latest.pinnedNoteStableKey)) {
          latest.pinMode = false;
          latest.pinnedNoteStableKey = null;
        }
        writeBindings(latest);
      }
      const note = result.selectedNote;
      if (!note) {
        mathPalette?.close();
        bridge.cancelMathEdit();
        noteLinkPopover?.hide();
        bridge.unmount();
        noteContextTray?.clear();
      } else if (
        bridge.getActiveNoteStableKey() === note.stableKey &&
        bridge.isReadOnly() === !note.editable
      ) {
        // Same note (e.g. pinned note or shared Better Notes main note): update tabID in place.
        bridge.setTabID(next.tabID);
      } else {
        mathPalette?.close();
        bridge.cancelMathEdit();
        noteLinkPopover?.hide();
        noteContextTray?.clear();
        const noteItem = z.Items.get(note.itemID) || (await z.Items.getAsync(note.itemID));
        if (token !== version) return;
        if (!noteItem) throw Error("无法加载目标笔记");
        await bridge.mountNote({
          doc,
          hostEl: view.editorHostEl,
          noteItem,
          tabID: next.tabID,
          readOnly: !note.editable,
          onNoteSelectionChange,
          onOpenMathPalette,
          onEditMathFormula,
        });
      }
      if (token !== version) return;
      paper = next;
      state.paperTitle = next.paperTitle;
      state.paperStableKey = next.targetStableKey;
      state.libraryID = next.libraryID;
      state.editable = next.editable;
      state.notes = notes;
      state.pinMode = readBindings().pinMode;
      state.betterNotesMainKey = notes.find(n => n.kind === "better-notes-main")?.stableKey ?? null;
      state.hasBetterNotesMain = !!state.betterNotesMainKey;
      state.visible = true;
      state.activeNoteStableKey = bridge.getActiveNoteStableKey();
      state.activeNoteEditable = !!state.activeNoteStableKey && !bridge.isReadOnly()
        && bridge.getActiveNoteItem()?.isEditable?.() !== false;
      ensureReaderFeatures();
      dockOrderGuard.repair();
      render();
    } catch (error) {
      if (token !== version) return;
      clearPaper();
      z.logError(error);
      warn(error);
    } finally {
      if (token === version) switching = false;
    }
  }
  function destroy() {
    closed = true;
    version++;
    cleanup.runAll();
  }
  try {
    const contentBase = rootURI.startsWith("chrome://") ? rootURI : rootURI + "chrome/content/";
    const link = doc.createElementNS(HTML_NS, "link");
    link.setAttribute("rel", "stylesheet");
    link.setAttribute("href", contentBase + "styles/sideNotes.css?t=" + Date.now());
    cleanup.addDom(link);
    (doc.head || doc.documentElement).append(link);
    anchor.before(view.paneEl, view.splitterEl);
    dockOrderGuard = attachDockOrderGuard(win, anchor, view.paneEl, view.splitterEl);
    cleanup.add(dockOrderGuard.destroy);
    floatingController = attachFloatingController(win, {
      paneEl: view.paneEl, headerEl: view.headerEl,
      getState: () => ({
        visible: state.visible, collapsed: state.collapsed, floating: state.floating,
        alwaysOnTop: state.alwaysOnTop, snapToDock, rect: floatRect,
        dockedWidth: clampPaneWidth(state.width, win.innerWidth),
      }),
      onSetFloating: setFloating,
      onUpdateRect(rect, commit) {
        floatRect = rect;
        if (commit) writeFloatRect(rect);
      },
      onAutoHide() {
        if (!state.alwaysOnTop && state.floating && !state.collapsed) toggle();
      },
    });
    cleanup.add(floatingController.destroy);
    toolbarBtn = attachReaderToolbarButton(win, toggle, state.visible && !state.collapsed);
    cleanup.add(() => toolbarBtn?.destroy());
    bindShortcuts(win, cleanup, () => state.visible, captureRight, toggle);
    cleanup.add(() => aiCaptureCleanup?.runAll());
    let dragStartX = 0;
    let dragStartWidth = PANE_DEFAULT_WIDTH;
    const applyWidth = (px: number) => {
      state.width = px;
      view.paneEl.style.width = `${px}px`;
      view.paneEl.style.flexBasis = `${px}px`;
    };
    cleanup.addListener(view.splitterEl, "mousedown", (ev) => {
      const e = ev as MouseEvent;
      if (e.button !== 0 || !state.visible || state.collapsed || state.floating) return;
      e.preventDefault();
      e.stopPropagation();
      draggingSplitter = true;
      dragStartX = e.clientX;
      dragStartWidth = Math.round(view.paneEl.getBoundingClientRect().width) || state.width || PANE_DEFAULT_WIDTH;
      view.splitterEl.setAttribute("state", "dragging");
    });
    cleanup.addListener(win, "mousemove", (ev) => {
      if (!draggingSplitter || state.floating) return;
      const e = ev as MouseEvent;
      applyWidth(clampPaneWidth(dragStartWidth + (e.clientX - dragStartX), win.innerWidth));
    });
    function finishSplitterDrag() {
      if (!draggingSplitter) return;
      draggingSplitter = false;
      view.splitterEl.removeAttribute("state");
      if (!state.visible || state.collapsed || state.floating) return;
      const clamped = clampPaneWidth(state.width, win.innerWidth);
      setPref("width", clamped);
      applyWidth(clamped);
    }
    cleanup.addListener(win, "mouseup", finishSplitterDrag);
    cleanup.addListener(win, "blur", finishSplitterDrag);
    cleanup.addListener(win, "resize", () => {
      if (!state.visible || state.collapsed || state.floating) return;
      const clamped = clampPaneWidth(state.width, win.innerWidth);
      if (clamped !== state.width) applyWidth(clamped);
    });
    if (anchor.id === "tabs-deck") {
      const id = z.Notifier.registerObserver({
        notify(event: string, type: string) {
          if (type === "tab" && ["select", "load", "close"].includes(event)) void refresh();
        }
      }, ["tab"], "zsn-tabs");
      cleanup.add(() => z.Notifier.unregisterObserver(id));
    } else {
      const timer = win.setInterval(() => {
        if (paper) win.clearInterval(timer);
        else if (!switching) void refresh();
      }, 300);
      cleanup.add(() => win.clearInterval(timer));
    }
    cleanup.add(deferUntilFrame(win, () => {
      // A tab notification may already have started the first refresh.
      if (version === 0) void refresh();
    }));
    return { saveSync: () => bridge.saveSync(), syncPrefs, destroy };
  } catch (error) { destroy(); throw error; }
}
