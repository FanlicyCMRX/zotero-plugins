/**
 * Shared locked contracts for Zotero Side Notes plugin.
 * Owned by Antigravity (Coordinator). Workers must import from this file without modifying it.
 */

export const PLUGIN_ID = "zotero-side-notes@fanlicycmrx.github.io";
export const PREF_BRANCH = "extensions.zotero-side-notes.";

/** Stable cross-session key: `${libraryID}:${itemKey}` */
export type StableItemKey = string;

export type NoteSourceKind = "child" | "better-notes-main" | "pinned" | "standalone";

export interface NoteSummary {
  /** Numeric Zotero item ID (runtime only) */
  itemID: number;
  /** Stable key: `${libraryID}:${itemKey}` */
  stableKey: StableItemKey;
  libraryID: number;
  itemKey: string;
  title: string;
  kind: NoteSourceKind;
  parentStableKey: StableItemKey | null;
  /** Parent bibliographic item title for display & search (when child note) */
  parentTitle?: string;
  /** Plain-text preview line(s) extracted from note body */
  snippet?: string;
  /** Zotero collection (folder) paths this note or its parent item belongs to */
  collections?: string[];
  dateModified: string;
  editable: boolean;
}

export interface PaperContext {
  tabID: string;
  windowType: "main" | "reader";
  /** Attachment item ID currently open in reader */
  attachmentItemID: number;
  /** Parent bibliographic item (or attachment itself if standalone) */
  targetItemID: number;
  targetStableKey: StableItemKey;
  libraryID: number;
  paperTitle: string;
  editable: boolean;
}

export interface BindingMap {
  [paperStableKey: StableItemKey]: StableItemKey;
}

export interface BindingState {
  /** Per-paper remembered note binding (paperStableKey -> noteStableKey) */
  perPaperBindings: BindingMap;
  /** If true, stay on pinnedNoteStableKey across paper switches (ideal for Better Notes Main Note) */
  pinMode: boolean;
  /** Global pinned note key (e.g. Better Notes Main Note) */
  pinnedNoteStableKey: StableItemKey | null;
}

export interface BindingResolution {
  selectedNote: NoteSummary | null;
  reason:
    | "pinned"
    | "remembered"
    | "single-child"
    | "latest-child"
    | "better-notes-main"
    | "none";
  staleBindingCleared: boolean;
  needsCreation: boolean;
}

export type CaptureSource = "awesome-gpt" | "selection" | "manual";

export interface CapturePayload {
  source: CaptureSource;
  /** Raw HTML captured from AI output or selection (preferred when available) */
  rawHtml?: string;
  /** Plain text or Markdown fallback */
  rawMarkdown?: string;
  /** Optional label for attribution header (e.g. "Awesome GPT") */
  sourceLabel?: string;
  /** Optional snapshot of paper title at capture click time */
  paperTitle?: string;
  /** Optional snapshot of target note stableKey at capture click time */
  targetNoteStableKey?: StableItemKey;
}

export interface ConvertedContent {
  /** Clean, sanitized Zotero ProseMirror-compatible HTML ready for insertHTML */
  html: string;
  /** Plain text preview (trimmed, single-line) */
  previewText: string;
  /** Deterministic content fingerprint for idempotency / duplicate click guard */
  contentHash: string;
  /** Whether LaTeX formulas were detected and preserved */
  hasMath: boolean;
  /** True when oversized input exceeded maxLength and was truncated */
  truncated?: boolean;
}

export interface ConvertOptions {
  /** Wrap captured AI block in a subtle blockquote with source label */
  includeSourceHeader?: boolean;
  sourceLabel?: string;
  /** Include compact timestamp in attribution */
  timestamp?: string;
  /** Max allowed HTML length in characters before safe truncation */
  maxLength?: number;
}

export interface InsertResult {
  ok: boolean;
  method: "editor-postmessage" | "item-fallback" | "duplicate-skipped" | "failed";
  noteStableKey?: StableItemKey;
  message: string;
}

export type ToastLevel = "info" | "success" | "warn" | "error";

export interface ToastOptions {
  message: string;
  level?: ToastLevel;
  durationMs?: number;
}

export interface PaneViewCallbacks {
  onToggleCollapse: () => void;
  onSelectNote: (noteStableKey: StableItemKey) => void;
  onCreateChildNote: () => void;
  onCreateStandaloneNote: () => void;
  onDeleteNote: (noteStableKey: StableItemKey) => void;
  onTogglePinMode: () => void;
  onInsertMath: (anchorRect?: DOMRect | null) => void;
  onCaptureSelection: () => void;
  onSelectBetterNotesMain: () => void;
  onRefreshNotes: () => void;
  onLoadAllNotes: () => Promise<NoteSummary[]>;
  onSetExpandedFolder: (folder: string | null) => void;
  onSetFolderListHeight: (heightPx: number) => void;
  onToggleFloating: () => void;
  onToggleAlwaysOnTop: () => void;
}

export interface PaneViewState {
  visible: boolean;
  collapsed: boolean;
  width: number;
  floating: boolean;
  alwaysOnTop: boolean;
  paperStableKey: StableItemKey | null;
  libraryID: number | null;
  paperTitle: string;
  editable: boolean;
  pinMode: boolean;
  notes: NoteSummary[];
  activeNoteStableKey: StableItemKey | null;
  activeNoteEditable?: boolean;
  hasBetterNotesMain: boolean;
  betterNotesMainKey: StableItemKey | null;
  expandedFolder: string | null;
  folderListHeight: number;
}

export interface PaneViewHandle {
  /** Outer <vbox id="zsn-left-pane"> element */
  paneEl: HTMLElement;
  /** Native <splitter id="zsn-left-splitter"> element */
  splitterEl: HTMLElement;
  /** Top header bar used as drag handle for detach / floating move */
  headerEl: HTMLElement;
  /** Container div/vbox where <note-editor> is mounted */
  editorHostEl: HTMLElement;
  /** Toast notification container */
  toastHostEl: HTMLElement;
  updateState: (state: PaneViewState) => void;
  showToast: (options: ToastOptions) => void;
  destroy: () => void;
}

export interface CleanupHandle {
  add: (fn: () => void, label?: string) => void;
  addDom: (el: Element | null | undefined, label?: string) => void;
  addListener: (
    target: EventTarget,
    event: string,
    handler: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  addObserver: (observer: { disconnect: () => void }, label?: string) => void;
  runAll: () => void;
  size: () => number;
}

export interface SelectionViewportRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PdfLinkPosition {
  pageIndex: number;
  rects?: number[][];
}

export interface PdfLinkAnnotation {
  attachmentURI: string;
  position: PdfLinkPosition;
  pageLabel?: string;
  citationItem?: { uris: string[] };
}

export interface PdfLinkTarget {
  mode: "selection" | "pdf";
  /** Short UI label, e.g. "链接选中原文 · p.775" or "链接当前 PDF · 第 4 页" */
  label: string;
  pageLabel?: string;
  annotation: PdfLinkAnnotation;
}

export interface NoteLinkPopoverHandle {
  show: (rect: SelectionViewportRect, target: PdfLinkTarget, onLink: () => Promise<void>) => void;
  hide: () => void;
  destroy: () => void;
}

export interface NoteSelectionOptions {
  /** Hold Alt while selecting to accumulate multiple note excerpts */
  append?: boolean;
  /** Exact raw selected plain text (without Markdown heading/list prefixes) for PDF linking */
  rawSelectedText?: string;
  /** Selection bounding rect translated into the parent chrome window's client coordinates */
  viewportRect?: SelectionViewportRect | null;
  /** Suppress PDF link popover when selection touches protected/rich/multi-block nodes or native Zotero popups */
  suppressPdfLink?: boolean;
}

export interface MathEditSession {
  token: string;
  noteKey: StableItemKey;
  latex: string;
  displayMode: boolean;
  canChangeDisplayMode: boolean;
}

export interface EditorMountOptions {
  doc: Document;
  hostEl: HTMLElement;
  noteItem: any;
  tabID: string;
  readOnly?: boolean;
  onNoteSelectionChange?: (selectedText: string | null, options?: NoteSelectionOptions) => void;
  onOpenMathPalette?: (anchorRect?: DOMRect | null) => void;
  onEditMathFormula?: (session: MathEditSession, anchorRect?: DOMRect | null) => void;
}

export interface MathSymbolItem {
  glyph: string;
  label: string;
  latex: string;
}

export interface MathSymbolGroup {
  id: string;
  label: string;
  items: MathSymbolItem[];
}

export interface MathTemplateItem {
  preview: string;
  label: string;
  template: string;
  preferDisplay?: boolean;
}

export interface MathStructureCategory {
  id: string;
  label: string;
  badge: string;
  items: MathTemplateItem[];
}

export interface MathPaletteCallbacks {
  onInsertFormula: (latex: string, displayMode: boolean) => Promise<boolean>;
  onReplaceFormula?: (token: string, latex: string, displayMode: boolean) => Promise<boolean>;
  onCancelEdit?: (token: string) => void;
  onInsertNativeBlank: () => Promise<boolean>;
}

export interface FloatRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MathPaletteHandle {
  toggle: (anchorRect?: DOMRect | null) => void;
  open: (anchorRect?: DOMRect | null) => void;
  openEdit: (session: MathEditSession, anchorRect?: DOMRect | null) => void;
  close: () => void;
  isOpen: () => boolean;
  setDefaultDisplayMode: (displayMode: boolean) => void;
  destroy: () => void;
}

export interface EditorBridgeHandle {
  mountNote: (opts: EditorMountOptions) => Promise<void>;
  setTabID: (tabID: string) => void;
  getActiveNoteItem: () => any | null;
  getActiveNoteStableKey: () => StableItemKey | null;
  insertHtml: (
    html: string,
    contentHash: string,
    targetStableKey?: StableItemKey
  ) => Promise<InsertResult>;
  insertMath: () => Promise<boolean>;
  insertMathFormula: (
    latex: string,
    displayMode: boolean,
    targetStableKey?: StableItemKey
  ) => Promise<InsertResult>;
  replaceMathFormula: (
    token: string,
    latex: string,
    displayMode: boolean
  ) => Promise<InsertResult>;
  cancelMathEdit: (token?: string) => void;
  linkSelectionToPdf: (
    selectedText: string,
    annotation: PdfLinkAnnotation,
    targetStableKey?: StableItemKey
  ) => Promise<InsertResult>;
  saveSync: () => void;
  focus: () => Promise<void>;
  unmount: () => void;
}
