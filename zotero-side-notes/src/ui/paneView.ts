/**
 * Left Companion Note Pane UI View (Zotero 10 Native Aesthetic).
 * Header: [Logo] [Note Title / Notes List Toggle] [+] [∑] [⋯] [«]
 * Body switches seamlessly between:
 *  - Native `<note-editor>` editing view
 *  - Zotero-native full-pane Notes Browser (`🔍 搜索笔记` + `条目笔记` + folder-grouped `所有笔记`)
 */

import type {
  NoteSummary,
  PaneViewCallbacks,
  PaneViewHandle,
  PaneViewState,
  ToastOptions,
} from "../types";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { createBrandLogoSvg } from "./logo";
import { clampPaneWidth, createHtml, createSvgIcon, HTML_NS, PANE_DEFAULT_WIDTH, SVG_NS } from "../utils";

const INITIAL_RENDER_LIMIT = 160;
const RENDER_PAGE_STEP = 160;
const UNFILED_FOLDER = "未分类";
const WEEKDAYS_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

function createXul(doc: Document, tag: string): HTMLElement {
  const xulDoc = doc as Document & { createXULElement?: (name: string) => HTMLElement };
  if (typeof xulDoc.createXULElement === "function") {
    return xulDoc.createXULElement(tag);
  }
  return doc.createElementNS(HTML_NS, "div");
}

function createPaperIcon(doc: Document): SVGSVGElement {
  return createSvgIcon(
    doc,
    [
      "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z",
      "M14 2v6h6",
      "M8 13h8",
      "M8 17h6",
    ],
    14,
    "1.6"
  );
}

function createFolderIcon(doc: Document, open = false): SVGSVGElement {
  return createSvgIcon(
    doc,
    open
      ? ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3V7Z", "M3 10h18l-1.6 7.5A2 2 0 0 1 17.4 19H6.6a2 2 0 0 1-2-1.5L3 10Z"]
      : ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"],
    13.5,
    "1.7"
  );
}

/** Native Zotero-style yellow-top sticky note icon for standalone notes. */
function createStandaloneNoteIcon(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const body = doc.createElementNS(SVG_NS, "path");
  body.setAttribute(
    "d",
    "M5 3.5h14a1.5 1.5 0 0 1 1.5 1.5v11.5L15.5 21H5A1.5 1.5 0 0 1 3.5 19.5V5A1.5 1.5 0 0 1 5 3.5Z"
  );
  body.setAttribute("stroke", "currentColor");
  body.setAttribute("stroke-width", "1.6");
  body.setAttribute("stroke-linejoin", "round");

  const band = doc.createElementNS(SVG_NS, "path");
  band.setAttribute("d", "M4.2 4.5C4.2 3.9 4.7 3.5 5.3 3.5h13.4c.6 0 1.1.4 1.1 1v3.3H4.2V4.5Z");
  band.setAttribute("fill", "#f5b700");

  const fold = doc.createElementNS(SVG_NS, "path");
  fold.setAttribute("d", "M15.5 21v-4.5H20");
  fold.setAttribute("stroke", "currentColor");
  fold.setAttribute("stroke-width", "1.5");
  fold.setAttribute("stroke-linejoin", "round");

  svg.append(band, body, fold);
  return svg;
}

export function formatNoteTime(dateModified: string, now: Date = new Date()): string {
  const raw = (dateModified || "").trim();
  if (!raw) return "";
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? raw.replace(" ", "T") + "Z" : raw;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86400000);

  if (diffDays === 0) {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  if (diffDays > 0 && diffDays < 7) {
    return WEEKDAYS_ZH[d.getDay()] || "";
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function matchesNoteQuery(note: NoteSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const kindHint =
    note.kind === "better-notes-main"
      ? "better notes bn 主笔记"
      : note.parentStableKey
        ? "条目笔记 子笔记"
        : "独立笔记";
  const folderHint = note.collections?.length ? note.collections.join(" ") : UNFILED_FOLDER;
  const haystack = `${note.title || ""} ${note.snippet || ""} ${note.parentTitle || ""} ${folderHint} ${kindHint}`.toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

export interface NoteFolderGroup {
  folder: string;
  isUnfiled: boolean;
  notes: NoteSummary[];
}

export function groupNotesByFolder(
  notes: NoteSummary[],
  preferredFolders: string[] = []
): NoteFolderGroup[] {
  const map = new Map<string, NoteSummary[]>();
  for (const note of notes) {
    const folders = note.collections?.length ? note.collections : [UNFILED_FOLDER];
    for (const folder of folders) {
      let bucket = map.get(folder);
      if (!bucket) {
        bucket = [];
        map.set(folder, bucket);
      }
      bucket.push(note);
    }
  }

  const prefRoots = new Set(
    preferredFolders
      .filter((f) => f && f !== UNFILED_FOLDER)
      .map((f) => f.split(" / ")[0] || f)
  );
  const groups: NoteFolderGroup[] = [];
  for (const [folder, bucket] of map.entries()) {
    bucket.sort((a, b) => (b.dateModified || "").localeCompare(a.dateModified || ""));
    groups.push({ folder, isUnfiled: folder === UNFILED_FOLDER, notes: bucket });
  }

  groups.sort((a, b) => {
    if (a.isUnfiled !== b.isUnfiled) return a.isUnfiled ? 1 : -1;
    const aSegs = a.folder.split(" / ");
    const bSegs = b.folder.split(" / ");
    const aRootPref = prefRoots.has(aSegs[0] || "") ? 1 : 0;
    const bRootPref = prefRoots.has(bSegs[0] || "") ? 1 : 0;
    if (aRootPref !== bRootPref) return bRootPref - aRootPref;
    const len = Math.min(aSegs.length, bSegs.length);
    for (let i = 0; i < len; i++) {
      const cmp = aSegs[i]!.localeCompare(bSegs[i]!, "zh-CN", { numeric: true });
      if (cmp !== 0) return cmp;
    }
    return aSegs.length - bSegs.length;
  });

  return groups;
}

/**
 * Keeps all collapsed folder paths pinned together at the top so expanding a single folder
 * never pushes subsequent folder paths down to the bottom of a long note list.
 */
export function partitionFolderGroups(
  groups: NoteFolderGroup[],
  expandedFolder: string | null
): { collapsedTop: NoteFolderGroup[]; expandedGroup: NoteFolderGroup | null } {
  if (!expandedFolder) {
    return { collapsedTop: groups, expandedGroup: null };
  }
  let expandedGroup: NoteFolderGroup | null = null;
  const collapsedTop: NoteFolderGroup[] = [];
  for (const g of groups) {
    if (!expandedGroup && g.folder === expandedFolder) expandedGroup = g;
    else collapsedTop.push(g);
  }
  return { collapsedTop, expandedGroup };
}

export function createPaneView(
  doc: Document,
  callbacks: PaneViewCallbacks
): PaneViewHandle {
  const cleanup = new CleanupManager();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const bind = cleanup.addListener.bind(cleanup);

  // 1. Outer XUL vbox (docked to the left of #tabs-deck or #zotero-reader)
  const paneEl = createXul(doc, "vbox");
  paneEl.id = "zsn-left-pane";
  paneEl.setAttribute("hidden", "true");
  paneEl.style.width = `${PANE_DEFAULT_WIDTH}px`;
  paneEl.style.flexBasis = `${PANE_DEFAULT_WIDTH}px`;

  // 2. Native XUL horizontal splitter
  const splitterEl = createXul(doc, "splitter");
  splitterEl.id = "zsn-left-splitter";
  splitterEl.setAttribute("orient", "horizontal");
  splitterEl.setAttribute("resizebefore", "closest");
  splitterEl.setAttribute("resizeafter", "closest");
  splitterEl.setAttribute("collapse", "before");
  splitterEl.setAttribute("hidden", "true");
  splitterEl.appendChild(createXul(doc, "grippy"));

  // 3. Minimalist Header Toolbar: [Logo] [Note Title / Notes List Toggle] [+] [∑] [⋯] [«]
  const header = createHtml(doc, "div", "zsn-header");
  header.title = "按住顶栏拖动可浮空，拖至左边缘可吸附回侧栏";

  const brandIcon = createHtml(doc, "span", "zsn-brand-icon");
  brandIcon.appendChild(createBrandLogoSvg(doc, { size: 16, active: false }));

  const pickerBtn = createHtml(doc, "button", "zsn-note-picker-btn");
  pickerBtn.type = "button";
  pickerBtn.setAttribute("aria-expanded", "false");
  pickerBtn.title = "展开全部笔记列表（按文件夹分类、支持滚轮浏览与检索）";

  const pickerLabel = createHtml(doc, "span", "zsn-note-picker-label");
  pickerLabel.textContent = "所有笔记";

  const pickerChevron = createHtml(doc, "span", "zsn-note-picker-chevron");
  pickerChevron.appendChild(createSvgIcon(doc, ["m6 9 6 6 6-6"], 12, "1.9"));

  pickerBtn.append(pickerLabel, pickerChevron);

  const actions = createHtml(doc, "div", "zsn-actions");

  const createBtn = createHtml(doc, "button", "zsn-icon-btn");
  createBtn.type = "button";
  createBtn.title = "为当前论文新建条目笔记";
  createBtn.appendChild(createSvgIcon(doc, ["M12 5v14", "M5 12h14"], 15, "1.7"));

  const mathBtn = createHtml(doc, "button", "zsn-icon-btn");
  mathBtn.type = "button";
  mathBtn.title = "在光标处插入行内/块级 LaTeX 公式 (Alt+M / Ctrl+Shift+M)";
  mathBtn.appendChild(createSvgIcon(doc, ["M17.5 6H7.2l5.3 6-5.3 6h10.3"], 15, "1.75"));

  const moreWrap = createHtml(doc, "div", "zsn-more-wrap");
  const moreBtn = createHtml(doc, "button", "zsn-icon-btn");
  moreBtn.type = "button";
  moreBtn.title = "更多操作";
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.setAttribute("aria-expanded", "false");
  moreBtn.appendChild(createSvgIcon(doc, ["M6 12h.01", "M12 12h.01", "M18 12h.01"], 15, "2.5"));

  const moreMenu = createHtml(doc, "div", "zsn-more-menu");
  moreMenu.setAttribute("role", "menu");
  moreMenu.hidden = true;

  const makeMenuItem = (label: string, shortcut?: string) => {
    const btn = createHtml(doc, "button", "zsn-menu-item");
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    const textSpan = createHtml(doc, "span", "zsn-menu-label");
    textSpan.textContent = label;
    btn.appendChild(textSpan);
    if (shortcut) {
      const kbd = createHtml(doc, "span", "zsn-menu-kbd");
      kbd.textContent = shortcut;
      btn.appendChild(kbd);
    }
    return { btn, textSpan };
  };

  const bnMenuItem = makeMenuItem("切换到 Better Notes 主笔记", "BN");
  bnMenuItem.btn.hidden = true;
  const floatMenuItem = makeMenuItem("切换为浮空窗口");
  const alwaysOnTopMenuItem = makeMenuItem("浮空常置顶");
  alwaysOnTopMenuItem.btn.hidden = true;
  const pinMenuItem = makeMenuItem("固定当前笔记（跨论文保持）");
  const captureMenuItem = makeMenuItem("写入右侧选中文本", "Ctrl+Shift+I");
  const refreshMenuItem = makeMenuItem("刷新笔记列表");

  moreMenu.append(
    bnMenuItem.btn,
    floatMenuItem.btn,
    alwaysOnTopMenuItem.btn,
    pinMenuItem.btn,
    captureMenuItem.btn,
    refreshMenuItem.btn
  );
  moreWrap.append(moreBtn, moreMenu);

  const collapseBtn = createHtml(doc, "button", "zsn-icon-btn");
  collapseBtn.type = "button";
  collapseBtn.title = "收起左侧伴读笔记栏 (Alt+Shift+N)";
  collapseBtn.appendChild(createSvgIcon(doc, ["M11.5 16.5 7 12l4.5-4.5", "M17 16.5 12.5 12 17 7.5"], 15, "1.7"));

  actions.append(createBtn, mathBtn, moreWrap, collapseBtn);
  header.append(brandIcon, pickerBtn, actions);

  // 4. Context subbar
  const subbar = createHtml(doc, "div", "zsn-subbar");
  const paperLabel = createHtml(doc, "span", "zsn-paper-label");
  paperLabel.textContent = "等待打开论文…";
  const modeBadge = createHtml(doc, "button", "zsn-mode-badge");
  modeBadge.type = "button";
  modeBadge.textContent = "跟随论文";
  modeBadge.title = "点击切换「跟随论文 / 固定当前笔记」模式";
  subbar.append(paperLabel, modeBadge);

  // 5. Body container: native <note-editor> host + Zotero-native full-pane Notes Browser + toasts
  const body = createHtml(doc, "div", "zsn-body");
  const editorHostEl = createHtml(doc, "div", "zsn-editor-host");

  const notesBrowser = createHtml(doc, "div", "zsn-notes-browser");
  notesBrowser.hidden = true;

  const searchBar = createHtml(doc, "div", "zsn-browser-search-bar");
  const searchBox = createHtml(doc, "div", "zsn-browser-search-box");
  const searchIcon = createHtml(doc, "span", "zsn-browser-search-icon");
  searchIcon.appendChild(
    createSvgIcon(doc, ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.35-4.35"], 14, "1.8")
  );
  const searchInput = createHtml(doc, "input", "zsn-browser-search-input");
  searchInput.type = "text";
  searchInput.placeholder = "搜索笔记（标题 / 摘要 / 文件夹）";
  searchInput.setAttribute("aria-label", "搜索笔记");
  searchInput.autocomplete = "off";

  const searchClearBtn = createHtml(doc, "button", "zsn-browser-search-clear");
  searchClearBtn.type = "button";
  searchClearBtn.title = "清空搜索";
  searchClearBtn.hidden = true;
  searchClearBtn.appendChild(createSvgIcon(doc, ["M18 6 6 18", "M6 6l12 12"], 12, "2"));

  searchBox.append(searchIcon, searchInput, searchClearBtn);
  searchBar.appendChild(searchBox);

  const browserBody = createHtml(doc, "div", "zsn-browser-body");

  const createSection = (sectionClass: string, titleText: string, addTitle: string, toggleTitle: string, contentClass: string) => {
    const section = createHtml(doc, "div", `zsn-browser-section ${sectionClass}`);
    const secHeader = createHtml(doc, "div", "zsn-section-header");
    const secTitle = createHtml(doc, "span", "zsn-section-title");
    secTitle.textContent = titleText;
    const secActions = createHtml(doc, "div", "zsn-section-actions");

    const addBtn = createHtml(doc, "button", "zsn-section-icon-btn");
    addBtn.type = "button";
    addBtn.title = addTitle;
    addBtn.appendChild(createSvgIcon(doc, ["M12 5v14", "M5 12h14"], 14, "1.8"));

    const toggleBtn = createHtml(doc, "button", "zsn-section-icon-btn zsn-section-chevron");
    toggleBtn.type = "button";
    toggleBtn.title = toggleTitle;
    toggleBtn.appendChild(createSvgIcon(doc, ["m6 9 6 6 6-6"], 14, "1.8"));

    secActions.append(addBtn, toggleBtn);
    secHeader.append(secTitle, secActions);
    const contentEl = createHtml(doc, "div", contentClass);
    section.append(secHeader, contentEl);
    return { section, secHeader, secTitle, addBtn, toggleBtn, contentEl };
  };

  const itemSec = createSection("zsn-item-section", "条目笔记", "新建条目笔记", "展开/折叠条目笔记", "zsn-section-cards");
  const allSec = createSection("zsn-all-section", "所有笔记", "新建独立笔记", "展开/折叠所有笔记", "zsn-folder-list");
  const { section: itemSection, secHeader: itemSectionHeader, secTitle: itemSectionTitle, addBtn: itemAddBtn, toggleBtn: itemToggleBtn, contentEl: itemCardsEl } = itemSec;
  const { section: allSection, secHeader: allSectionHeader, secTitle: allSectionTitle, addBtn: allAddBtn, toggleBtn: allToggleBtn, contentEl: allGroupsEl } = allSec;

  browserBody.append(itemSection, allSection);
  notesBrowser.append(searchBar, browserBody);

  const toastHostEl = createHtml(doc, "div", "zsn-toast-host");

  // Apple-style right-click context menu for note cards
  const cardCtxMenu = createHtml(doc, "div", "zsn-card-ctx-menu");
  cardCtxMenu.setAttribute("role", "menu");
  cardCtxMenu.hidden = true;

  const ctxOpenBtn = createHtml(doc, "button", "zsn-ctx-menu-item");
  ctxOpenBtn.type = "button";
  ctxOpenBtn.setAttribute("role", "menuitem");
  ctxOpenBtn.append(
    createSvgIcon(doc, ["M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"], 13, "1.8"),
    Object.assign(createHtml(doc, "span"), { textContent: "打开笔记" })
  );

  const ctxDivider = createHtml(doc, "div", "zsn-ctx-menu-divider");

  const ctxDeleteBtn = createHtml(doc, "button", "zsn-ctx-menu-item zsn-ctx-danger");
  ctxDeleteBtn.type = "button";
  ctxDeleteBtn.setAttribute("role", "menuitem");
  ctxDeleteBtn.append(
    createSvgIcon(
      doc,
      ["M3 6h18", "M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2", "M19 6v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6", "M10 11v6", "M14 11v6"],
      13,
      "1.8"
    ),
    Object.assign(createHtml(doc, "span"), { textContent: "移入回收站" })
  );

  cardCtxMenu.append(ctxOpenBtn, ctxDivider, ctxDeleteBtn);
  (doc.body || doc.documentElement).appendChild(cardCtxMenu);

  body.append(editorHostEl, notesBrowser, toastHostEl);
  paneEl.append(header, subbar, body);

  // Browser state (all levels collapsed by default; remembers single expanded folder)
  let latestState: PaneViewState | null = null;
  let lastPaperStableKey: string | null = null;
  let lastLibraryID: number | null = null;
  let allLibraryNotes: NoteSummary[] | null = null;
  let mergedCacheKey: { stateNotes: NoteSummary[]; allNotes: NoteSummary[] | null } | null = null;
  let mergedCacheVal: { currentItemNotes: NoteSummary[]; allSorted: NoteSummary[]; preferredFolders: string[] } | null = null;
  let ctxTargetNote: NoteSummary | null = null;
  let browserOpen = false;
  let itemSectionExpanded = false;
  let allSectionExpanded = true;
  let expandedFolder: string | null = null;
  let expandedFolderInitialized = false;
  let folderListHeight = 0;
  let lastSyncedFolderHeight: number | null = null;
  let draggingFolderResizer = false;
  let folderDragStartY = 0;
  let folderDragStartHeight = 0;
  let folderDragMaxHeight = 320;
  let activeCollapsedWrap: HTMLElement | null = null;
  let activeResizerEl: HTMLElement | null = null;
  let loadToken = 0;
  let loadingAll = false;
  let renderLimit = INITIAL_RENDER_LIMIT;

  const closeMenu = () => {
    if (moreMenu.hidden) return;
    moreMenu.hidden = true;
    moreBtn.setAttribute("aria-expanded", "false");
    moreBtn.classList.remove("zsn-active");
  };

  const closeCardCtxMenu = () => {
    if (cardCtxMenu.hidden) return;
    cardCtxMenu.hidden = true;
    ctxTargetNote = null;
  };

  const openCardCtxMenu = (note: NoteSummary, clientX: number, clientY: number) => {
    closeMenu();
    ctxTargetNote = note;
    ctxDeleteBtn.disabled = !note.editable;
    ctxDeleteBtn.title = note.editable ? "将此笔记移入 Zotero 回收站" : "当前文库为只读，无法删除";
    cardCtxMenu.hidden = false;
    const vw = doc.defaultView?.innerWidth || doc.documentElement?.clientWidth || 1200;
    const vh = doc.defaultView?.innerHeight || doc.documentElement?.clientHeight || 800;
    const rect = cardCtxMenu.getBoundingClientRect();
    const w = rect.width || 148;
    const h = rect.height || 76;
    const x = Math.max(8, Math.min(clientX, Math.max(8, vw - w - 8)));
    const y = Math.max(8, Math.min(clientY, Math.max(8, vh - h - 8)));
    cardCtxMenu.style.left = `${Math.round(x)}px`;
    cardCtxMenu.style.top = `${Math.round(y)}px`;
  };

  const syncHeaderLabel = () => {
    const state = latestState;
    const activeKey = state?.activeNoteStableKey ?? null;
    const activeNote =
      state?.notes.find((n) => n.stableKey === activeKey) ||
      allLibraryNotes?.find((n) => n.stableKey === activeKey) ||
      null;

    const showingBrowser = browserOpen || !activeKey;
    pickerBtn.setAttribute("aria-expanded", String(showingBrowser));
    pickerBtn.classList.toggle("zsn-open", showingBrowser);

    if (activeNote) {
      const prefix = activeNote.kind === "better-notes-main" ? "[BN] " : "";
      const title = `${prefix}${activeNote.title || "未命名笔记"}`;
      pickerLabel.textContent = showingBrowser ? `返回 · ${title}` : title;
      pickerBtn.title = showingBrowser
        ? `返回编辑「${title}」`
        : `${title}（点击展开全部笔记列表）`;
    } else {
      pickerLabel.textContent = "所有笔记";
      pickerBtn.title = "检索全部笔记或点击 + 新建条目笔记";
    }
  };

  /** Use <div role="button" tabindex="0"> like Zotero's own notesBox.js so Gecko button styles never collapse the card body. */
  const buildNoteCard = (note: NoteSummary, activeKey: string | null, now: Date): HTMLElement => {
    const card = createHtml(doc, "div", "zsn-note-card");
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    if (note.stableKey === activeKey) card.classList.add("zsn-selected");
    card.dataset.zsnKey = note.stableKey;

    const isChild = Boolean(note.parentStableKey);

    const cardHeader = createHtml(doc, "div", "zsn-card-header");
    const iconWrap = createHtml(doc, "span", "zsn-card-icon");
    iconWrap.appendChild(isChild ? createPaperIcon(doc) : createStandaloneNoteIcon(doc));

    const headerText = createHtml(doc, "span", "zsn-card-header-text");
    const headerLabel = isChild
      ? note.parentTitle || "论文条目"
      : note.title || "未命名笔记";
    headerText.textContent = headerLabel;
    headerText.title = headerLabel;

    cardHeader.append(iconWrap, headerText);

    if (note.kind === "better-notes-main") {
      const bnBadge = createHtml(doc, "span", "zsn-card-bn-badge");
      bnBadge.textContent = "BN";
      cardHeader.appendChild(bnBadge);
    }

    const cardBody = createHtml(doc, "div", "zsn-card-body");

    if (isChild) {
      const titleEl = createHtml(doc, "div", "zsn-card-title");
      titleEl.textContent = note.title || "未命名笔记";
      cardBody.appendChild(titleEl);
    }

    if (note.snippet) {
      const snippetEl = createHtml(doc, "div", "zsn-card-snippet");
      snippetEl.textContent = note.snippet;
      cardBody.appendChild(snippetEl);
    }

    const timeText = formatNoteTime(note.dateModified, now);
    if (timeText) {
      const timeEl = createHtml(doc, "div", "zsn-card-time");
      timeEl.textContent = timeText;
      cardBody.appendChild(timeEl);
    }

    card.append(cardHeader, cardBody);

    const activate = () => {
      browserOpen = false;
      notesBrowser.hidden = true;
      syncHeaderLabel();
      callbacks.onSelectNote(note.stableKey);
    };
    card.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      activate();
    });
    card.addEventListener("keydown", (ev) => {
      const e = ev as KeyboardEvent;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        activate();
      }
    });
    card.addEventListener("contextmenu", (ev) => {
      const e = ev as MouseEvent;
      e.preventDefault();
      e.stopPropagation();
      openCardCtxMenu(note, e.clientX, e.clientY);
    });
    return card;
  };

  const getMergedNotes = () => {
    const stateNotes = latestState?.notes ?? [];
    if (
      mergedCacheVal &&
      mergedCacheKey &&
      mergedCacheKey.stateNotes === stateNotes &&
      mergedCacheKey.allNotes === allLibraryNotes
    ) {
      return mergedCacheVal;
    }
    const childKeys = new Set(
      stateNotes.filter((n) => n.kind === "child").map((n) => n.stableKey)
    );
    const byKey = new Map<string, NoteSummary>();
    if (allLibraryNotes) {
      for (const n of allLibraryNotes) byKey.set(n.stableKey, n);
    }
    for (const n of stateNotes) {
      const existing = byKey.get(n.stableKey);
      if (!existing) {
        byKey.set(n.stableKey, n);
      } else {
        byKey.set(n.stableKey, {
          ...existing,
          kind: n.kind === "better-notes-main" ? "better-notes-main" : existing.kind,
          parentTitle: existing.parentTitle || n.parentTitle,
          snippet: existing.snippet || n.snippet,
          collections: existing.collections?.length ? existing.collections : n.collections,
        });
      }
    }
    const allSorted = [...byKey.values()].sort((a, b) =>
      (b.dateModified || "").localeCompare(a.dateModified || "")
    );
    const currentItemNotes = allSorted.filter((n) => childKeys.has(n.stableKey));
    const preferredFolders = [
      ...new Set(currentItemNotes.flatMap((n) => n.collections || [])),
    ];
    mergedCacheKey = { stateNotes, allNotes: allLibraryNotes };
    mergedCacheVal = { currentItemNotes, allSorted, preferredFolders };
    return mergedCacheVal;
  };

  const renderBrowser = () => {
    const query = searchInput.value.trim();
    searchClearBtn.hidden = query.length === 0;
    const activeKey = latestState?.activeNoteStableKey ?? null;
    const editable = Boolean(latestState?.editable);
    const now = new Date();
    const { currentItemNotes, allSorted, preferredFolders } = getMergedNotes();

    const filteredItemNotes = query
      ? currentItemNotes.filter((n) => matchesNoteQuery(n, query))
      : currentItemNotes;
    const filteredAllNotes = query
      ? allSorted.filter((n) => matchesNoteQuery(n, query))
      : allSorted;

    itemAddBtn.hidden = !editable;
    allAddBtn.hidden = !editable;

    // Section 1: 条目笔记
    itemSectionTitle.textContent = filteredItemNotes.length
      ? `条目笔记 (${filteredItemNotes.length})`
      : "条目笔记";
    itemToggleBtn.classList.toggle("zsn-expanded", itemSectionExpanded);
    itemCardsEl.hidden = !itemSectionExpanded;
    itemCardsEl.replaceChildren();

    if (itemSectionExpanded) {
      if (filteredItemNotes.length) {
        for (const note of filteredItemNotes) {
          itemCardsEl.appendChild(buildNoteCard(note, activeKey, now));
        }
      } else if (!query) {
        const empty = createHtml(doc, "div", "zsn-section-empty");
        empty.textContent = editable
          ? "当前论文暂无条目笔记，点击右上角 + 新建"
          : "当前文库为只读，无法新建条目笔记";
        itemCardsEl.appendChild(empty);
      }
    }

    // Section 2: 所有笔记 (grouped by Zotero collections / folders)
    allSectionTitle.textContent =
      loadingAll && !allLibraryNotes
        ? "所有笔记（加载中…）"
        : filteredAllNotes.length
          ? `所有笔记 (${filteredAllNotes.length})`
          : "所有笔记";
    allToggleBtn.classList.toggle("zsn-expanded", allSectionExpanded);
    allGroupsEl.hidden = !allSectionExpanded;
    allGroupsEl.replaceChildren();

    if (!allSectionExpanded) return;

    if (!filteredAllNotes.length) {
      const empty = createHtml(doc, "div", "zsn-section-empty");
      empty.textContent = loadingAll
        ? "正在加载全部笔记…"
        : query
          ? "未找到匹配的笔记"
          : "文库暂无笔记";
      allGroupsEl.appendChild(empty);
      return;
    }

    const buildFolderHeader = (
      group: NoteFolderGroup,
      isOpen: boolean,
      onToggle: () => void
    ): HTMLElement => {
      const folderHeader = createHtml(doc, "div", "zsn-folder-header");
      if (isOpen) folderHeader.classList.add("zsn-folder-open");
      folderHeader.setAttribute("role", "button");
      folderHeader.setAttribute("tabindex", "0");
      folderHeader.setAttribute("aria-expanded", String(isOpen));

      const folderIcon = createHtml(doc, "span", "zsn-folder-icon");
      folderIcon.appendChild(createFolderIcon(doc, isOpen));

      const folderName = createHtml(doc, "span", "zsn-folder-name");
      folderName.title = group.folder;
      const parts = group.folder.split(" / ");
      if (parts.length > 1) {
        const prefixSpan = createHtml(doc, "span", "zsn-folder-prefix");
        prefixSpan.textContent = parts.slice(0, -1).join(" / ") + " / ";
        const leafSpan = createHtml(doc, "span", "zsn-folder-leaf");
        leafSpan.textContent = parts[parts.length - 1]!;
        folderName.append(prefixSpan, leafSpan);
      } else {
        folderName.textContent = group.folder;
      }

      const folderCount = createHtml(doc, "span", "zsn-folder-count");
      folderCount.textContent = String(group.notes.length);

      const folderChevron = createHtml(doc, "span", "zsn-folder-chevron");
      folderChevron.classList.toggle("zsn-expanded", isOpen);
      folderChevron.appendChild(createSvgIcon(doc, ["m6 9 6 6 6-6"], 12.5, "1.8"));

      folderHeader.append(folderIcon, folderName, folderCount, folderChevron);
      folderHeader.addEventListener("click", onToggle);
      folderHeader.addEventListener("keydown", (ev) => {
        const e = ev as KeyboardEvent;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      });
      return folderHeader;
    };

    const setSingleExpandedFolder = (next: string | null) => {
      expandedFolder = next;
      renderLimit = INITIAL_RENDER_LIMIT;
      callbacks.onSetExpandedFolder(next);
      renderBrowser();
    };

    const attachLazyScroll = (scroller: HTMLElement, totalItems: number) => {
      scroller.addEventListener("scroll", () => {
        if (notesBrowser.hidden) return;
        const nearBottom =
          scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 100;
        if (!nearBottom || renderLimit >= totalItems) return;
        const prevTop = scroller.scrollTop;
        renderLimit += RENDER_PAGE_STEP;
        renderBrowser();
        const nextScroller = allGroupsEl.querySelector<HTMLElement>(".zsn-expanded-cards, .zsn-search-results");
        if (nextScroller) nextScroller.scrollTop = prevTop;
      });
    };

    const folderGroups = groupNotesByFolder(filteredAllNotes, preferredFolders);

    // Search mode: expand all matching folders inside a single scrollable container without altering remembered folder
    if (query.length > 0) {
      const searchWrap = createHtml(doc, "div", "zsn-search-results");
      let renderedCount = 0;
      let truncated = false;
      for (const group of folderGroups) {
        const groupEl = createHtml(doc, "div", "zsn-folder-group");
        groupEl.appendChild(
          buildFolderHeader(group, true, () => {
            searchInput.value = "";
            setSingleExpandedFolder(group.folder);
          })
        );
        const cardsWrap = createHtml(doc, "div", "zsn-folder-cards");
        for (const note of group.notes) {
          if (renderedCount >= renderLimit) {
            truncated = true;
            break;
          }
          cardsWrap.appendChild(buildNoteCard(note, activeKey, now));
          renderedCount++;
        }
        groupEl.appendChild(cardsWrap);
        searchWrap.appendChild(groupEl);
        if (truncated) break;
      }
      if (truncated) {
        const hint = createHtml(doc, "div", "zsn-section-more");
        hint.textContent = `向下滚动查看更多（已显示 ${renderedCount} 条）`;
        searchWrap.appendChild(hint);
      }
      attachLazyScroll(searchWrap, filteredAllNotes.length);
      allGroupsEl.appendChild(searchWrap);
      return;
    }

    // Normal mode: ALL collapsed folder paths stay pinned at the TOP (clustered by hierarchy, resizable);
    // at most ONE expanded folder sits below!
    const { collapsedTop, expandedGroup } = partitionFolderGroups(folderGroups, expandedFolder);
    activeCollapsedWrap = null;
    activeResizerEl = null;

    if (collapsedTop.length > 0) {
      const collapsedWrap = createHtml(doc, "div", "zsn-collapsed-folders");
      if (expandedGroup) {
        collapsedWrap.classList.add("zsn-has-expanded");
        if (folderListHeight > 0) {
          collapsedWrap.style.height = `${folderListHeight}px`;
          collapsedWrap.style.maxHeight = "78%";
          collapsedWrap.style.flex = "0 0 auto";
        }
      }
      let prevRoot: string | null = null;
      for (const group of collapsedTop) {
        const root = group.isUnfiled ? "__unfiled__" : (group.folder.split(" / ")[0] || group.folder);
        const row = buildFolderHeader(group, false, () => setSingleExpandedFolder(group.folder));
        if (prevRoot !== null && prevRoot !== root) {
          row.classList.add("zsn-folder-cluster-start");
        }
        prevRoot = root;
        collapsedWrap.appendChild(row);
      }
      allGroupsEl.appendChild(collapsedWrap);
      activeCollapsedWrap = collapsedWrap;

      if (expandedGroup) {
        const resizer = createHtml(doc, "div", "zsn-folder-resizer");
        resizer.setAttribute("role", "separator");
        resizer.setAttribute("aria-orientation", "horizontal");
        resizer.title = "上下拖动调节目录栏高度（双击恢复默认）";
        resizer.appendChild(createHtml(doc, "span", "zsn-folder-resizer-grip"));
        resizer.addEventListener("mousedown", (ev) => {
          const e = ev as MouseEvent;
          if (e.button !== 0 || !activeCollapsedWrap) return;
          e.preventDefault();
          e.stopPropagation();
          draggingFolderResizer = true;
          folderDragStartY = e.clientY;
          folderDragStartHeight = Math.round(activeCollapsedWrap.getBoundingClientRect().height) || 120;
          const listHeight = allGroupsEl.getBoundingClientRect().height || 400;
          folderDragMaxHeight = Math.max(80, Math.floor(listHeight * 0.78));
          resizer.classList.add("zsn-dragging");
        });
        resizer.addEventListener("dblclick", (e) => {
          e.preventDefault();
          e.stopPropagation();
          folderListHeight = 0;
          callbacks.onSetFolderListHeight(0);
          renderBrowser();
        });
        allGroupsEl.appendChild(resizer);
        activeResizerEl = resizer;
      }
    }

    if (expandedGroup) {
      const expandedWrap = createHtml(doc, "div", "zsn-expanded-folder");
      expandedWrap.appendChild(
        buildFolderHeader(expandedGroup, true, () => setSingleExpandedFolder(null))
      );
      const cardsWrap = createHtml(doc, "div", "zsn-folder-cards zsn-expanded-cards");
      const slice = expandedGroup.notes.slice(0, renderLimit);
      for (const note of slice) {
        cardsWrap.appendChild(buildNoteCard(note, activeKey, now));
      }
      if (expandedGroup.notes.length > slice.length) {
        const hint = createHtml(doc, "div", "zsn-section-more");
        hint.textContent = `向下滚动查看更多（已显示 ${slice.length} / ${expandedGroup.notes.length}）`;
        cardsWrap.appendChild(hint);
      }
      attachLazyScroll(cardsWrap, expandedGroup.notes.length);
      expandedWrap.appendChild(cardsWrap);
      allGroupsEl.appendChild(expandedWrap);
    }
  };

  const refreshAllLibraryNotes = () => {
    loadingAll = true;
    const token = ++loadToken;
    void callbacks
      .onLoadAllNotes()
      .then((notes) => {
        if (token !== loadToken) return;
        allLibraryNotes = notes;
        loadingAll = false;
        if (!notesBrowser.hidden) renderBrowser();
        syncHeaderLabel();
      })
      .catch(() => {
        if (token !== loadToken) return;
        loadingAll = false;
        if (!notesBrowser.hidden) renderBrowser();
      });
  };

  const openBrowser = (focusSearch = true) => {
    closeMenu();
    browserOpen = true;
    notesBrowser.hidden = false;
    renderLimit = INITIAL_RENDER_LIMIT;
    if (!searchInput.value.trim()) {
      itemSectionExpanded = false;
      allSectionExpanded = true;
    }
    syncHeaderLabel();
    renderBrowser();
    refreshAllLibraryNotes();
    if (focusSearch) searchInput.focus();
  };

  const closeBrowser = () => {
    if (!latestState?.activeNoteStableKey) return;
    browserOpen = false;
    notesBrowser.hidden = true;
    syncHeaderLabel();
  };

  // Wire UI events
  bind(pickerBtn, "mousedown", (e) => e.preventDefault());
  bind(pickerBtn, "click", (e) => {
    e.stopPropagation();
    if (notesBrowser.hidden) openBrowser(true);
    else closeBrowser();
  });

  bind(searchInput, "input", () => {
    renderLimit = INITIAL_RENDER_LIMIT;
    if (searchInput.value.trim()) {
      itemSectionExpanded = true;
      allSectionExpanded = true;
    }
    renderBrowser();
  });

  bind(searchInput, "keydown", (ev) => {
    const e = ev as KeyboardEvent;
    if (e.key === "Escape") {
      e.preventDefault();
      if (searchInput.value) {
        searchInput.value = "";
        renderBrowser();
      } else {
        closeBrowser();
      }
    } else if (e.key === "Enter") {
      const firstCard = browserBody.querySelector<HTMLElement>(".zsn-note-card");
      if (firstCard) {
        e.preventDefault();
        firstCard.click();
      }
    }
  });

  bind(searchClearBtn, "mousedown", (e) => e.preventDefault());
  bind(searchClearBtn, "click", (e) => {
    e.stopPropagation();
    searchInput.value = "";
    renderLimit = INITIAL_RENDER_LIMIT;
    renderBrowser();
    searchInput.focus();
  });

  bind(itemSectionHeader, "click", () => {
    itemSectionExpanded = !itemSectionExpanded;
    renderBrowser();
  });
  bind(itemAddBtn, "click", (e) => {
    e.stopPropagation();
    browserOpen = false;
    notesBrowser.hidden = true;
    callbacks.onCreateChildNote();
  });
  bind(itemToggleBtn, "click", (e) => {
    e.stopPropagation();
    itemSectionExpanded = !itemSectionExpanded;
    renderBrowser();
  });

  bind(allSectionHeader, "click", () => {
    allSectionExpanded = !allSectionExpanded;
    renderBrowser();
  });
  bind(allAddBtn, "click", (e) => {
    e.stopPropagation();
    browserOpen = false;
    notesBrowser.hidden = true;
    callbacks.onCreateStandaloneNote();
  });
  bind(allToggleBtn, "click", (e) => {
    e.stopPropagation();
    allSectionExpanded = !allSectionExpanded;
    renderBrowser();
  });

  bind(ctxOpenBtn, "click", (e) => {
    e.stopPropagation();
    const target = ctxTargetNote;
    closeCardCtxMenu();
    if (!target) return;
    browserOpen = false;
    notesBrowser.hidden = true;
    syncHeaderLabel();
    callbacks.onSelectNote(target.stableKey);
  });
  bind(ctxDeleteBtn, "click", (e) => {
    e.stopPropagation();
    const target = ctxTargetNote;
    closeCardCtxMenu();
    if (!target || !target.editable) return;
    allLibraryNotes = null;
    callbacks.onDeleteNote(target.stableKey);
  });

  bind(createBtn, "click", () => {
    closeMenu();
    closeCardCtxMenu();
    browserOpen = false;
    notesBrowser.hidden = true;
    callbacks.onCreateChildNote();
  });
  bind(mathBtn, "mousedown", (e) => e.preventDefault());
  bind(mathBtn, "click", () => {
    closeMenu();
    closeCardCtxMenu();
    callbacks.onInsertMath(mathBtn.getBoundingClientRect());
  });
  bind(moreBtn, "mousedown", (e) => e.preventDefault());
  bind(moreBtn, "click", (e) => {
    e.stopPropagation();
    closeCardCtxMenu();
    const open = moreMenu.hidden;
    moreMenu.hidden = !open;
    moreBtn.setAttribute("aria-expanded", String(open));
    moreBtn.classList.toggle("zsn-active", open);
  });
  bind(bnMenuItem.btn, "click", () => {
    closeMenu();
    browserOpen = false;
    notesBrowser.hidden = true;
    callbacks.onSelectBetterNotesMain();
  });
  bind(floatMenuItem.btn, "click", () => {
    closeMenu();
    callbacks.onToggleFloating();
  });
  bind(alwaysOnTopMenuItem.btn, "click", () => {
    closeMenu();
    callbacks.onToggleAlwaysOnTop();
  });
  bind(pinMenuItem.btn, "click", () => {
    closeMenu();
    callbacks.onTogglePinMode();
  });
  bind(modeBadge, "click", () => callbacks.onTogglePinMode());
  bind(captureMenuItem.btn, "mousedown", (e) => e.preventDefault());
  bind(captureMenuItem.btn, "click", () => {
    closeMenu();
    callbacks.onCaptureSelection();
  });
  bind(refreshMenuItem.btn, "click", () => {
    closeMenu();
    allLibraryNotes = null;
    callbacks.onRefreshNotes();
    if (!notesBrowser.hidden) refreshAllLibraryNotes();
  });
  bind(collapseBtn, "click", () => {
    closeMenu();
    callbacks.onToggleCollapse();
  });
  bind(
    doc,
    "mousedown",
    (e) => {
      const target = e.target as Node;
      if (!moreMenu.hidden && !moreWrap.contains(target)) closeMenu();
      if (!cardCtxMenu.hidden && !cardCtxMenu.contains(target)) closeCardCtxMenu();
    },
    true
  );
  bind(
    doc,
    "keydown",
    (e) => {
      if ((e as KeyboardEvent).key === "Escape") {
        closeMenu();
        closeCardCtxMenu();
      }
    },
    true
  );
  bind(browserBody, "scroll", () => { if (!cardCtxMenu.hidden) closeCardCtxMenu(); }, true);
  const dragWin = doc.defaultView || doc;
  bind(dragWin, "mousemove", (ev) => {
    if (!draggingFolderResizer || !activeCollapsedWrap) return;
    const e = ev as MouseEvent;
    const next = Math.max(36, Math.min(folderDragMaxHeight, Math.round(folderDragStartHeight + (e.clientY - folderDragStartY))));
    folderListHeight = next;
    activeCollapsedWrap.style.height = `${next}px`;
    activeCollapsedWrap.style.maxHeight = "78%";
    activeCollapsedWrap.style.flex = "0 0 auto";
  });
  const stopFolderResize = () => {
    if (!draggingFolderResizer) return;
    draggingFolderResizer = false;
    activeResizerEl?.classList.remove("zsn-dragging");
    if (folderListHeight > 0) callbacks.onSetFolderListHeight(folderListHeight);
  };
  bind(dragWin, "mouseup", stopFolderResize);
  bind(dragWin, "blur", stopFolderResize);

  const updateState = (state: PaneViewState) => {
    const nextPaperKey = state.paperStableKey ?? null;
    const nextLibID = state.libraryID ?? null;
    const paperChanged = lastPaperStableKey !== nextPaperKey;
    const libraryChanged = lastLibraryID !== nextLibID;
    lastPaperStableKey = nextPaperKey;
    lastLibraryID = nextLibID;
    latestState = state;
    if (libraryChanged) {
      loadToken++;
      allLibraryNotes = null;
      mergedCacheKey = null;
      mergedCacheVal = null;
    }
    if (!expandedFolderInitialized) {
      expandedFolderInitialized = true;
      expandedFolder = state.expandedFolder || null;
    }
    const nextFolderHeight = Math.max(0, Math.round(state.folderListHeight || 0));
    if (!draggingFolderResizer && lastSyncedFolderHeight !== nextFolderHeight) {
      lastSyncedFolderHeight = nextFolderHeight;
      folderListHeight = nextFolderHeight;
    }
    if (paperChanged) {
      browserOpen = false;
      searchInput.value = "";
    }

    const showPane = state.visible && !state.collapsed;
    if (showPane) {
      paneEl.removeAttribute("hidden");
      paneEl.removeAttribute("collapsed");
      paneEl.removeAttribute("width");
      if (!state.floating) {
        const clamped = clampPaneWidth(state.width, doc.defaultView?.innerWidth);
        paneEl.style.width = `${clamped}px`;
        paneEl.style.flexBasis = `${clamped}px`;
      }
    } else {
      closeMenu();
      closeCardCtxMenu();
      paneEl.setAttribute("hidden", "true");
    }

    if (showPane && !state.floating) {
      splitterEl.removeAttribute("hidden");
      splitterEl.removeAttribute("collapsed");
    } else {
      splitterEl.setAttribute("hidden", "true");
    }

    floatMenuItem.textSpan.textContent = state.floating ? "吸附回左侧边栏" : "切换为浮空窗口";
    floatMenuItem.btn.classList.toggle("zsn-menu-active", state.floating);
    alwaysOnTopMenuItem.btn.hidden = !state.floating;
    alwaysOnTopMenuItem.textSpan.textContent = state.alwaysOnTop ? "✓ 浮空常置顶" : "浮空常置顶";
    alwaysOnTopMenuItem.btn.classList.toggle("zsn-menu-active", state.floating && state.alwaysOnTop);

    const hasActiveNote = Boolean(state.activeNoteStableKey);
    const shouldShowBrowser = showPane && (browserOpen || !hasActiveNote);
    const wasHidden = notesBrowser.hidden;
    notesBrowser.hidden = !shouldShowBrowser;

    if (shouldShowBrowser) {
      if (wasHidden || allLibraryNotes === null) {
        if (wasHidden && !searchInput.value.trim()) {
          itemSectionExpanded = false;
          allSectionExpanded = true;
        }
        refreshAllLibraryNotes();
      }
      renderBrowser();
    }

    syncHeaderLabel();

    bnMenuItem.btn.hidden = !state.hasBetterNotesMain;
    bnMenuItem.btn.classList.toggle(
      "zsn-menu-active",
      Boolean(
        state.betterNotesMainKey &&
          state.activeNoteStableKey === state.betterNotesMainKey
      )
    );

    pinMenuItem.textSpan.textContent = state.pinMode
      ? "✓ 取消固定（恢复跟随论文）"
      : "固定当前笔记（跨论文保持）";
    pinMenuItem.btn.classList.toggle("zsn-menu-active", state.pinMode);

    createBtn.disabled = !state.editable;
    mathBtn.disabled = !hasActiveNote || shouldShowBrowser;

    paperLabel.textContent = state.paperTitle || "伴读笔记";
    paperLabel.title = state.paperTitle || "";

    modeBadge.textContent = state.pinMode ? "已固定笔记" : "跟随论文";
    modeBadge.classList.toggle("zsn-pinned", state.pinMode);
  };

  const showToast = (options: ToastOptions) => {
    const toast = createHtml(
      doc,
      "div",
      `zsn-toast zsn-toast-${options.level || "info"}`
    );
    const text = createHtml(doc, "span");
    text.textContent = options.message;
    toast.appendChild(text);

    toastHostEl.appendChild(toast);

    const duration = options.durationMs ?? 3200;
    const timer = setTimeout(() => {
      timers.delete(timer);
      toast.remove();
    }, duration);
    timers.add(timer);
  };

  const destroy = () => {
    loadToken++;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    cleanup.runAll();
    cardCtxMenu.remove();
    paneEl.remove();
    splitterEl.remove();
  };

  return {
    paneEl,
    splitterEl,
    headerEl: header,
    editorHostEl,
    toastHostEl,
    updateState,
    showToast,
    destroy,
  };
}
