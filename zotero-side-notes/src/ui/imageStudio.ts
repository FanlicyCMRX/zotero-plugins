/**
 * Apple-meets-PPT Floating Image Annotation Studio (`#zsn-image-studio`).
 * Non-destructive vector editor over Zotero note images:
 *  - 120fps GPU-composited window dragging (`translate3d` + rAF) & responsive resize
 *  - PPT-style Shapes Gallery (lines, arrows, basic shapes, highlight, callout, braces, block arrow, freehand)
 *  - Inline-editable Text Boxes (full Chinese IME support) with direct numeric font-size input
 *  - Word-style Formula Drawer reusing `mathCatalog` (all symbols & 10 structure categories + live MathML preview);
 *    double-click any formula on canvas to edit in place
 *  - Contextual PPT Style Inspector (solid color swatches, stroke width/dash, fill, opacity, font, z-order)
 */

import type {
  ImageDashStyle,
  ImageEditSession,
  ImageFormulaObject,
  ImageObjectStyle,
  ImageScene,
  ImageSceneObject,
  ImageShapeKind,
  ImageShapeObject,
  ImageStudioCallbacks,
  ImageStudioHandle,
  ImageTextObject,
} from "../types";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { createHtml, createSvgIcon } from "../utils";
import {
  applyMathTemplate,
  MATH_STRUCTURE_CATEGORIES,
  MATH_SYMBOL_GROUPS,
} from "./mathCatalog";
import { readPngScene } from "../image/pngScene";
import { rasterizeFormula, type RenderedFormula } from "../image/formula";
import { createInteractiveMathPreview } from "./mathPreview";
import {
  cloneScene,
  computeMoveSnap,
  computeResizeSnap,
  createEmptyScene,
  createObjectId,
  exportSceneToPngBytes,
  getHandleCursor,
  getObjectBounds,
  hitTestHandle,
  hitTestObject,
  isPointShape,
  moveObject,
  renderAlignmentGuides,
  renderSceneObjects,
  renderSelectionOverlay,
  resizeObjectByHandle,
  SceneHistory,
  simplifyPoints,
  type AlignmentGuide,
  type ResizeHandle,
  type SceneViewTransform,
} from "../image/scene";

const STUDIO_ID = "zsn-image-studio";
const BACKDROP_ID = "zsn-image-studio-backdrop";

type ActiveTool = "select" | "text" | "formula" | ImageShapeKind;

interface ShapeMenuEntry {
  kind: ImageShapeKind;
  label: string;
  paths: string[];
}

const SHAPE_GROUPS: Array<{ title: string; items: ShapeMenuEntry[] }> = [
  {
    title: "线条与箭头",
    items: [
      { kind: "line", label: "直线", paths: ["M4 20 20 4"] },
      { kind: "arrow", label: "箭头", paths: ["M4 20 20 4", "M13 4h7v7"] },
      { kind: "double-arrow", label: "双向箭头", paths: ["M4 20 20 4", "M13 4h7v7", "M4 13v7h7"] },
      { kind: "elbow-arrow", label: "折线箭头", paths: ["M4 18h8V6h8", "M16 3l4 3-4 3"] },
      { kind: "freehand", label: "自由画笔", paths: ["M4 17c3-7 6-7 8 0s5 4 8-8"] },
    ],
  },
  {
    title: "基础形状",
    items: [
      { kind: "rect", label: "矩形", paths: ["M4 6h16v12H4z"] },
      { kind: "round-rect", label: "圆角矩形", paths: ["M7 6h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3z"] },
      { kind: "ellipse", label: "椭圆 / 圆", paths: ["M12 5a7 7 0 1 0 0 14 7 7 0 1 0 0-14z"] },
      { kind: "triangle", label: "三角形", paths: ["M12 4 20 19H4z"] },
      { kind: "diamond", label: "菱形", paths: ["M12 3 21 12 12 21 3 12z"] },
      { kind: "highlight", label: "荧光高亮框", paths: ["M4 7h16v10H4z", "M7 12h10"] },
      { kind: "callout", label: "标注气泡", paths: ["M4 5h16v11H11l-4 4v-4H4z"] },
      { kind: "brace-left", label: "左大括号", paths: ["M15 4c-3 0-3 2-3 4v2c0 1.5-1 2-2.5 2 1.5 0 2.5.5 2.5 2v2c0 2 0 4 3 4"] },
      { kind: "brace-right", label: "右大括号", paths: ["M9 4c3 0 3 2 3 4v2c0 1.5 1 2 2.5 2-1.5 0-2.5.5-2.5 2v2c0 2 0 4-3 4"] },
      { kind: "block-arrow", label: "粗右箭头", paths: ["M4 9h9V5l7 7-7 7v-4H4z"] },
    ],
  },
];

const ALL_SHAPES = SHAPE_GROUPS.flatMap(g => g.items);

const COLOR_SWATCHES = [
  "#1d1d1f", "#ffffff", "#ef4444", "#f97316", "#eab308",
  "#22c55e", "#007aff", "#6366f1", "#a855f7", "#64748b",
];

const STROKE_WIDTHS = [1, 2, 3, 5, 8];
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 160;

function clampFontSize(val: number): number {
  if (!Number.isFinite(val)) return 22;
  return Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Math.round(val)));
}

function defaultStyleForTool(tool: ActiveTool, base: ImageObjectStyle): ImageObjectStyle {
  if (tool === "highlight") {
    return { ...base, stroke: "#eab308", fill: "#fef08a", strokeWidth: 2, dash: "solid", opacity: 0.42 };
  }
  if (tool === "text") {
    return {
      ...base,
      stroke: "transparent",
      fill: null,
      strokeWidth: 0,
      dash: "solid",
      opacity: 1,
      fontSize: base.fontSize ?? 22,
      textColor: base.textColor ?? "#ef4444",
    };
  }
  if (tool === "formula") {
    return {
      ...base,
      stroke: "transparent",
      fill: null,
      strokeWidth: 0,
      dash: "solid",
      opacity: 1,
      fontSize: base.fontSize ?? 26,
      textColor: base.textColor ?? "#1d1d1f",
    };
  }
  return { ...base };
}

function decodeImageFromBytes(win: any, bytes: Uint8Array, mime: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const blob = new win.Blob([bytes], { type: mime || "image/png" });
    const url = win.URL.createObjectURL(blob);
    const img = new win.Image();
    img.onload = () => {
      win.URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      win.URL.revokeObjectURL(url);
      reject(new Error("无法解码图片"));
    };
    img.src = url;
  });
}

function formulaKey(latex: string, fontSize: number, color: string) {
  return `${latex}|${fontSize}|${color}`;
}

export function createImageStudio(win: any, callbacks: ImageStudioCallbacks): ImageStudioHandle {
  const doc: Document = win.document;
  const cleanup = new CleanupManager();

  // Core studio state
  let openState = false;
  let session: ImageEditSession | null = null;
  let originalBytes: Uint8Array | null = null;
  let baseImage: HTMLImageElement | null = null;
  let history: SceneHistory | null = null;
  let selectedId: string | null = null;
  let activeTool: ActiveTool = "select";
  let lastShapeTool: ImageShapeKind = "rect";
  let committing = false;

  let activeStyle: ImageObjectStyle = {
    stroke: "#ef4444",
    fill: null,
    strokeWidth: 3,
    dash: "solid",
    opacity: 1,
    fontSize: 22,
    bold: false,
    italic: false,
    textColor: "#ef4444",
  };

  let view: SceneViewTransform = { scale: 1, tx: 0, ty: 0 };
  const formulaCache = new Map<string, RenderedFormula>();
  let rafId: number | null = null;
  let winDragRafId: number | null = null;
  let enterAnimTimer: ReturnType<typeof setTimeout> | null = null;
  let spacePanning = false;
  let snapEnabled = true;
  let activeGuides: AlignmentGuide[] = [];
  let stageW = 0;
  let stageH = 0;

  // Inline text & Word-style formula drawer state
  let editingTextId: string | null = null;
  let editingFormulaId: string | null = null;
  let activeSymbolGroupId = MATH_SYMBOL_GROUPS[0]?.id || "basic";
  let activeStructureId = MATH_STRUCTURE_CATEGORIES[0]?.id || "fraction";
  let imeComposing = false;

  // Canvas pointer drag state
  let canvasAction:
    | { kind: "pan"; startX: number; startY: number; startTx: number; startTy: number }
    | { kind: "move"; id: string; startScene: { x: number; y: number }; snapshot: ImageScene; moved: boolean }
    | { kind: "resize"; id: string; handle: ResizeHandle; startObj: ImageSceneObject; snapshot: ImageScene; moved: boolean }
    | { kind: "draw"; obj: ImageShapeObject; startScene: { x: number; y: number } }
    | null = null;

  // 120fps GPU window drag / resize state (caches viewport bounds once on mousedown)
  let winDrag: {
    mode: "move" | "resize";
    startX: number;
    startY: number;
    left: number;
    top: number;
    w: number;
    h: number;
    vw: number;
    vh: number;
    minTop: number;
    curDx: number;
    curDy: number;
    pendingX: number;
    pendingY: number;
  } | null = null;

  // ── DOM Construction ──────────────────────────────────────────────────────────
  const backdrop = createHtml(doc, "div", "zsn-is-backdrop");
  backdrop.id = BACKDROP_ID;
  backdrop.hidden = true;
  cleanup.addDom(backdrop);

  const studio = createHtml(doc, "div", "zsn-image-studio");
  studio.id = STUDIO_ID;
  studio.hidden = true;
  studio.setAttribute("role", "dialog");
  studio.setAttribute("aria-label", "图片标注工作台");
  studio.tabIndex = -1;
  cleanup.addDom(studio);

  // 1. Header
  const header = createHtml(doc, "div", "zsn-is-header");
  header.title = "按住标题栏可拖动图片编辑浮窗";
  const titleWrap = createHtml(doc, "div", "zsn-is-title-wrap");
  const grip = createHtml(doc, "span", "zsn-is-grip");
  grip.appendChild(createSvgIcon(doc, ["M9 6h.01", "M9 12h.01", "M9 18h.01", "M15 6h.01", "M15 12h.01", "M15 18h.01"], 12, "2.4"));
  const badgeIcon = createHtml(doc, "span", "zsn-is-badge-icon");
  badgeIcon.appendChild(createSvgIcon(doc, ["M4 5h16v14H4z", "M4 15l4-4 4 4 3-3 5 5", "M9 9.5a1 1 0 1 0 0-.01"], 14, "1.8"));
  const titleEl = createHtml(doc, "span", "zsn-is-title");
  titleEl.textContent = "图片标注";
  const modePill = createHtml(doc, "span", "zsn-is-pill");
  modePill.textContent = "无损可再编辑";
  titleWrap.append(grip, badgeIcon, titleEl, modePill);

  const headerActions = createHtml(doc, "div", "zsn-is-header-actions");
  const historyGroup = createHtml(doc, "div", "zsn-is-seg-group");
  const undoBtn = createHtml(doc, "button", "zsn-is-icon-btn");
  undoBtn.type = "button";
  undoBtn.title = "撤销 (Ctrl+Z)";
  undoBtn.appendChild(createSvgIcon(doc, ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"], 14, "1.85"));

  const redoBtn = createHtml(doc, "button", "zsn-is-icon-btn");
  redoBtn.type = "button";
  redoBtn.title = "重做 (Ctrl+Y)";
  redoBtn.appendChild(createSvgIcon(doc, ["M15 14l5-5-5-5", "M20 9H9.5a5.5 5.5 0 0 0 0 11H13"], 14, "1.85"));
  historyGroup.append(undoBtn, redoBtn);

  const resetBtn = createHtml(doc, "button", "zsn-is-ghost-btn");
  resetBtn.type = "button";
  resetBtn.textContent = "清空标注";
  resetBtn.title = "清除所有标注，恢复原始底图（可撤销）";

  const cancelBtn = createHtml(doc, "button", "zsn-is-ghost-btn");
  cancelBtn.type = "button";
  cancelBtn.textContent = "取消";
  cancelBtn.title = "放弃本次修改 (Esc)";

  const confirmBtn = createHtml(doc, "button", "zsn-is-primary-btn");
  confirmBtn.type = "button";
  confirmBtn.textContent = "✓ 确认修改";
  confirmBtn.title = "保存修改并更新笔记中的图片 (Ctrl+Enter)";

  headerActions.append(historyGroup, resetBtn, cancelBtn, confirmBtn);
  header.append(titleWrap, headerActions);

  // 2. PPT Tool Strip
  const toolbar = createHtml(doc, "div", "zsn-is-toolbar");
  const toolGroup = createHtml(doc, "div", "zsn-is-tool-group");

  const makeToolBtn = (label: string, title: string, paths: string[]) => {
    const btn = createHtml(doc, "button", "zsn-is-tool-btn");
    btn.type = "button";
    btn.title = title;
    btn.appendChild(createSvgIcon(doc, paths, 15, "1.8"));
    const span = createHtml(doc, "span");
    span.textContent = label;
    btn.appendChild(span);
    return btn;
  };

  const selectToolBtn = makeToolBtn("选择", "选择 / 移动 / 缩放 (V)", ["M5 4l6 16 2.5-6.5L20 11z"]);
  const sep1 = createHtml(doc, "span", "zsn-is-tool-sep");

  const shapeToolWrap = createHtml(doc, "div", "zsn-is-shape-wrap");
  const shapeToolBtn = makeToolBtn("形状", "插入 PPT 形状（点击展开形状库）", ["M4 6h10v10H4z", "M15 10a5 5 0 1 1 0 10 5 5 0 0 1 0-10z"]);
  const shapeChevron = createHtml(doc, "span", "zsn-is-chevron");
  shapeChevron.textContent = "▾";
  shapeToolBtn.appendChild(shapeChevron);

  const shapePopover = createHtml(doc, "div", "zsn-is-shape-popover");
  shapePopover.hidden = true;
  for (const group of SHAPE_GROUPS) {
    const grpTitle = createHtml(doc, "div", "zsn-is-pop-title");
    grpTitle.textContent = group.title;
    const grid = createHtml(doc, "div", "zsn-is-pop-grid");
    for (const item of group.items) {
      const sbtn = createHtml(doc, "button", "zsn-is-shape-item");
      sbtn.type = "button";
      sbtn.title = item.label;
      sbtn.dataset.shape = item.kind;
      sbtn.appendChild(createSvgIcon(doc, item.paths, 18, "1.7"));
      const lbl = createHtml(doc, "span");
      lbl.textContent = item.label;
      sbtn.appendChild(lbl);
      cleanup.addListener(sbtn, "click", () => {
        lastShapeTool = item.kind;
        setActiveTool(item.kind);
        shapePopover.hidden = true;
      });
      grid.appendChild(sbtn);
    }
    shapePopover.append(grpTitle, grid);
  }
  shapeToolWrap.append(shapeToolBtn, shapePopover);

  const arrowQuickBtn = makeToolBtn("箭头", "快速绘制箭头", ["M4 20 20 4", "M13 4h7v7"]);
  const highlightQuickBtn = makeToolBtn("高亮", "半透明高亮标注框", ["M4 7h16v10H4z", "M7 12h10"]);
  const sep2 = createHtml(doc, "span", "zsn-is-tool-sep");
  const textToolBtn = makeToolBtn("文本框", "插入文本框 (T)", ["M4 6h16", "M12 6v13", "M9 19h6"]);
  const formulaToolBtn = makeToolBtn("公式", "打开公式助手插入 LaTeX 公式 (F)", ["M5 6h14", "M9 6v13", "M15 6v10a3 3 0 0 0 3 3"]);

  const sep3 = createHtml(doc, "span", "zsn-is-tool-sep");
  const snapToggleBtn = makeToolBtn(
    "智能对齐",
    "开启/关闭 PPT 智能对齐参考线（拖拽时按住 Alt 可临时关闭）",
    ["M4 6h16", "M8 10h8v4H8z", "M4 18h16"]
  );
  snapToggleBtn.classList.add("zsn-is-snap-btn");

  toolGroup.append(
    selectToolBtn, sep1,
    shapeToolWrap, arrowQuickBtn, highlightQuickBtn, sep2,
    textToolBtn, formulaToolBtn, sep3, snapToggleBtn
  );

  const objActions = createHtml(doc, "div", "zsn-is-obj-actions");
  objActions.hidden = true;
  const upLayerBtn = createHtml(doc, "button", "zsn-is-mini-btn");
  upLayerBtn.type = "button";
  upLayerBtn.textContent = "上移";
  upLayerBtn.title = "上移一层";
  const downLayerBtn = createHtml(doc, "button", "zsn-is-mini-btn");
  downLayerBtn.type = "button";
  downLayerBtn.textContent = "下移";
  downLayerBtn.title = "下移一层";
  const dupBtn = createHtml(doc, "button", "zsn-is-mini-btn");
  dupBtn.type = "button";
  dupBtn.textContent = "复制";
  dupBtn.title = "复制选中对象 (Ctrl+D)";
  const delBtn = createHtml(doc, "button", "zsn-is-mini-btn zsn-danger");
  delBtn.type = "button";
  delBtn.textContent = "删除";
  delBtn.title = "删除选中对象 (Delete)";
  objActions.append(upLayerBtn, downLayerBtn, dupBtn, delBtn);

  toolbar.append(toolGroup, objActions);

  // 3. Body: Canvas Stage + Floating Word-Style Formula Drawer + Contextual PPT Inspector
  const body = createHtml(doc, "div", "zsn-is-body");
  const stageWrap = createHtml(doc, "div", "zsn-is-stage-wrap");
  const canvas = createHtml(doc, "canvas", "zsn-is-canvas");
  const textOverlay = createHtml(doc, "textarea", "zsn-is-text-overlay");
  textOverlay.hidden = true;
  textOverlay.setAttribute("spellcheck", "false");

  // Word-style Floating Formula Drawer (borrowing full mathCatalog UX!)
  const formulaDrawer = createHtml(doc, "div", "zsn-is-formula-drawer");
  formulaDrawer.hidden = true;

  const fdHeader = createHtml(doc, "div", "zsn-is-fd-header");
  const fdTitleWrap = createHtml(doc, "div", "zsn-is-fd-title-wrap");
  const fdSigma = createHtml(doc, "span", "zsn-is-fd-sigma");
  fdSigma.appendChild(createSvgIcon(doc, ["M17.5 6.8V4.5H6.5L12.6 12L6.5 19.5H17.5V17.2"], 12, "2"));
  const fdTitle = createHtml(doc, "span", "zsn-is-fd-title");
  fdTitle.textContent = "插入公式";
  const fdEditPill = createHtml(doc, "span", "zsn-is-pill");
  fdEditPill.textContent = "编辑中";
  fdEditPill.hidden = true;
  fdTitleWrap.append(fdSigma, fdTitle, fdEditPill);

  const fdCloseBtn = createHtml(doc, "button", "zsn-is-icon-btn");
  fdCloseBtn.type = "button";
  fdCloseBtn.title = "关闭公式面板 (Esc)";
  fdCloseBtn.appendChild(createSvgIcon(doc, ["M18 6 6 18", "M6 6l12 12"], 13, "2"));
  fdHeader.append(fdTitleWrap, fdCloseBtn);

  // Symbol ribbon
  const fdSymSection = createHtml(doc, "div", "zsn-is-fd-section");
  const fdSymBar = createHtml(doc, "div", "zsn-is-fd-bar");
  const fdSymLabel = createHtml(doc, "span", "zsn-is-fd-label");
  fdSymLabel.textContent = "符号";
  const fdSymTabs = createHtml(doc, "div", "zsn-is-fd-tabs");
  fdSymBar.append(fdSymLabel, fdSymTabs);
  const fdSymGrid = createHtml(doc, "div", "zsn-is-fd-sym-grid");
  fdSymSection.append(fdSymBar, fdSymGrid);

  // Structure ribbon
  const fdStructSection = createHtml(doc, "div", "zsn-is-fd-section");
  const fdStructBar = createHtml(doc, "div", "zsn-is-fd-bar");
  const fdStructLabel = createHtml(doc, "span", "zsn-is-fd-label");
  fdStructLabel.textContent = "结构模板";
  const fdStructTip = createHtml(doc, "span", "zsn-is-fd-tip");
  fdStructTip.textContent = "选中下方公式再点模板可自动包裹";
  fdStructBar.append(fdStructLabel, fdStructTip);
  const fdStructRow = createHtml(doc, "div", "zsn-is-fd-struct-row");
  const fdStructTray = createHtml(doc, "div", "zsn-is-fd-tpl-tray");
  fdStructSection.append(fdStructBar, fdStructRow, fdStructTray);

  // Preview + Composer + Footer
  const fdComposerWrap = createHtml(doc, "div", "zsn-is-fd-composer-wrap");

  const formulaInput = createHtml(doc, "textarea", "zsn-is-fd-input");
  formulaInput.rows = 2;
  formulaInput.placeholder = "点击上方符号或结构模板组合，或直接键入 LaTeX（Ctrl+Enter 确认）…";
  formulaInput.setAttribute("spellcheck", "false");

  const fdMathPreview = createInteractiveMathPreview({
    doc,
    win,
    composer: formulaInput,
    compact: true,
  });
  cleanup.add(fdMathPreview.destroy);

  const fdFooter = createHtml(doc, "div", "zsn-is-fd-footer");
  const fdClearBtn = createHtml(doc, "button", "zsn-is-ghost-btn zsn-sm");
  fdClearBtn.type = "button";
  fdClearBtn.textContent = "清空";
  const fdHint = createHtml(doc, "span", "zsn-is-fd-tip");
  fdHint.textContent = "Ctrl + ↵ 确认 · Esc 取消";
  const formulaApplyBtn = createHtml(doc, "button", "zsn-is-primary-btn zsn-sm");
  formulaApplyBtn.type = "button";
  formulaApplyBtn.textContent = "↵ 添加公式";
  fdFooter.append(fdClearBtn, fdHint, formulaApplyBtn);

  fdComposerWrap.append(fdMathPreview.el, formulaInput, fdFooter);
  formulaDrawer.append(fdHeader, fdSymSection, fdStructSection, fdComposerWrap);

  const stageHint = createHtml(doc, "div", "zsn-is-stage-hint");
  stageHint.textContent = "双击文字或公式编辑 · Ctrl+滚轮缩放 · 空格拖动画布";

  const zoomBar = createHtml(doc, "div", "zsn-is-zoom-bar");
  const dimLabel = createHtml(doc, "span", "zsn-is-dim-label");
  const zoomOutBtn = createHtml(doc, "button", "zsn-is-zoom-btn");
  zoomOutBtn.type = "button";
  zoomOutBtn.textContent = "−";
  zoomOutBtn.title = "缩小";
  const zoomPct = createHtml(doc, "span", "zsn-is-zoom-pct");
  zoomPct.textContent = "100%";
  const zoomInBtn = createHtml(doc, "button", "zsn-is-zoom-btn");
  zoomInBtn.type = "button";
  zoomInBtn.textContent = "+";
  zoomInBtn.title = "放大";
  const zoomFitBtn = createHtml(doc, "button", "zsn-is-zoom-btn zsn-fit");
  zoomFitBtn.type = "button";
  zoomFitBtn.textContent = "适应";
  zoomFitBtn.title = "适应窗口 (Ctrl+0)";
  zoomBar.append(dimLabel, zoomOutBtn, zoomPct, zoomInBtn, zoomFitBtn);

  stageWrap.append(canvas, textOverlay, formulaDrawer, stageHint, zoomBar);

  // Right Contextual PPT Style Inspector (with solid swatches & custom font size input!)
  const inspector = createHtml(doc, "div", "zsn-is-inspector");

  const buildColorRow = (
    title: string,
    allowNone: boolean,
    onPick: (color: string | null) => void
  ) => {
    const sec = createHtml(doc, "div", "zsn-is-prop-card");
    const hdr = createHtml(doc, "div", "zsn-is-prop-label");
    hdr.textContent = title;
    const grid = createHtml(doc, "div", "zsn-is-swatch-grid");
    const buttons = new Map<string, HTMLButtonElement>();
    if (allowNone) {
      const noneBtn = createHtml(doc, "button", "zsn-is-swatch zsn-is-none");
      noneBtn.type = "button";
      noneBtn.title = "无";
      cleanup.addListener(noneBtn, "click", () => onPick(null));
      grid.appendChild(noneBtn);
      buttons.set("__none__", noneBtn);
    }
    for (const hex of COLOR_SWATCHES) {
      const sw = createHtml(doc, "button", "zsn-is-swatch");
      sw.type = "button";
      sw.title = hex;
      // Use !important so Zotero chrome button stylesheets never override solid swatch fills
      sw.style.setProperty("background", hex, "important");
      sw.style.setProperty("background-color", hex, "important");
      if (hex === "#ffffff") sw.classList.add("zsn-is-light-swatch");
      cleanup.addListener(sw, "click", () => onPick(hex));
      grid.appendChild(sw);
      buttons.set(hex.toLowerCase(), sw);
    }
    const customWrap = createHtml(doc, "label", "zsn-is-color-picker-btn");
    customWrap.title = "自定义颜色";
    const custom = createHtml(doc, "input", "zsn-is-color-input");
    custom.type = "color";
    custom.value = "#007aff";
    const customGlyph = createHtml(doc, "span", "zsn-is-color-plus");
    customGlyph.textContent = "+";
    cleanup.addListener(custom, "input", () => onPick(custom.value));
    customWrap.append(custom, customGlyph);
    grid.appendChild(customWrap);
    sec.append(hdr, grid);
    return {
      el: sec,
      sync(value: string | null) {
        const key = !value || value === "transparent" ? "__none__" : value.toLowerCase();
        for (const [k, btn] of buttons) btn.classList.toggle("zsn-active", k === key);
        if (value && /^#[0-9a-f]{6}$/i.test(value)) custom.value = value;
      },
    };
  };

  const strokeColorCtrl = buildColorRow("轮廓颜色", true, color => {
    updateStyle({
      stroke: color ?? "transparent",
      strokeWidth: color ? Math.max(1, getEffectiveStyle().strokeWidth || 2) : 0,
    });
  });
  const fillColorCtrl = buildColorRow("形状填充", true, color => updateStyle({ fill: color }));
  const textColorCtrl = buildColorRow("文字 / 公式颜色", false, color => {
    if (color) updateStyle({ textColor: color });
  });

  // Stroke & Appearance Card (Width + Dash + Opacity)
  const strokeCard = createHtml(doc, "div", "zsn-is-prop-card");

  const widthHdr = createHtml(doc, "div", "zsn-is-prop-label");
  widthHdr.textContent = "轮廓粗细 (px)";
  const widthRow = createHtml(doc, "div", "zsn-is-seg-row");
  const widthBtns = new Map<number, HTMLButtonElement>();
  for (const w of STROKE_WIDTHS) {
    const btn = createHtml(doc, "button", "zsn-is-seg-opt");
    btn.type = "button";
    btn.textContent = `${w}`;
    btn.title = `${w} px`;
    cleanup.addListener(btn, "click", () => {
      const cur = getEffectiveStyle();
      updateStyle({ strokeWidth: w, stroke: cur.stroke === "transparent" ? "#ef4444" : cur.stroke });
    });
    widthRow.appendChild(btn);
    widthBtns.set(w, btn);
  }

  const dashHdr = createHtml(doc, "div", "zsn-is-prop-label");
  dashHdr.textContent = "线条样式";
  const dashRow = createHtml(doc, "div", "zsn-is-seg-row");
  const dashDefs: Array<{ id: ImageDashStyle; label: string }> = [
    { id: "solid", label: "实线" },
    { id: "dashed", label: "虚线" },
    { id: "dotted", label: "点线" },
  ];
  const dashBtns = new Map<ImageDashStyle, HTMLButtonElement>();
  for (const d of dashDefs) {
    const btn = createHtml(doc, "button", "zsn-is-seg-opt");
    btn.type = "button";
    btn.textContent = d.label;
    cleanup.addListener(btn, "click", () => updateStyle({ dash: d.id }));
    dashRow.appendChild(btn);
    dashBtns.set(d.id, btn);
  }

  const opHdr = createHtml(doc, "div", "zsn-is-prop-label-row");
  const opTitle = createHtml(doc, "span");
  opTitle.textContent = "不透明度";
  const opValue = createHtml(doc, "span", "zsn-is-prop-val");
  opValue.textContent = "100%";
  opHdr.append(opTitle, opValue);
  const opSlider = createHtml(doc, "input", "zsn-is-slider");
  opSlider.type = "range";
  opSlider.min = "10";
  opSlider.max = "100";
  opSlider.step = "2";
  opSlider.value = "100";
  let sliderBaseScene: ImageScene | null = null;
  cleanup.addListener(opSlider, "mousedown", () => {
    if (history && selectedId) sliderBaseScene = cloneScene(history.current);
  });
  cleanup.addListener(opSlider, "input", () => {
    const v = Math.max(0.1, Math.min(1, Number(opSlider.value) / 100));
    opValue.textContent = `${Math.round(v * 100)}%`;
    updateStyle({ opacity: v }, false);
  });
  cleanup.addListener(opSlider, "change", () => {
    if (history && sliderBaseScene && selectedId) {
      const next = cloneScene(history.current);
      history.reset(sliderBaseScene);
      history.push(next);
      sliderBaseScene = null;
      syncUI();
    }
  });

  strokeCard.append(widthHdr, widthRow, dashHdr, dashRow, opHdr, opSlider);

  // Text / Formula Font Card (Direct numeric input + stepper!)
  const fontCard = createHtml(doc, "div", "zsn-is-prop-card");
  const fontHdr = createHtml(doc, "div", "zsn-is-prop-label");
  fontHdr.textContent = "字体大小与样式";

  const fontStepper = createHtml(doc, "div", "zsn-is-num-stepper");
  const fontDecBtn = createHtml(doc, "button", "zsn-is-step-btn");
  fontDecBtn.type = "button";
  fontDecBtn.textContent = "−";
  fontDecBtn.title = "减小字号";
  const fontSizeInput = createHtml(doc, "input", "zsn-is-num-input");
  fontSizeInput.type = "number";
  fontSizeInput.min = String(FONT_SIZE_MIN);
  fontSizeInput.max = String(FONT_SIZE_MAX);
  fontSizeInput.step = "1";
  fontSizeInput.value = "22";
  fontSizeInput.title = "直接输入字号 (8–160 px)";
  const fontUnit = createHtml(doc, "span", "zsn-is-num-unit");
  fontUnit.textContent = "px";
  const fontIncBtn = createHtml(doc, "button", "zsn-is-step-btn");
  fontIncBtn.type = "button";
  fontIncBtn.textContent = "+";
  fontIncBtn.title = "增大字号";
  fontStepper.append(fontDecBtn, fontSizeInput, fontUnit, fontIncBtn);

  const fontStyleRow = createHtml(doc, "div", "zsn-is-seg-row");
  const boldBtn = createHtml(doc, "button", "zsn-is-seg-opt");
  boldBtn.type = "button";
  boldBtn.textContent = "B 加粗";
  cleanup.addListener(boldBtn, "click", () => updateStyle({ bold: !getEffectiveStyle().bold }));
  const italicBtn = createHtml(doc, "button", "zsn-is-seg-opt");
  italicBtn.type = "button";
  italicBtn.textContent = "I 斜体";
  cleanup.addListener(italicBtn, "click", () => updateStyle({ italic: !getEffectiveStyle().italic }));
  const editFormulaBtn = createHtml(doc, "button", "zsn-is-seg-opt zsn-accent-opt");
  editFormulaBtn.type = "button";
  editFormulaBtn.textContent = "编辑公式";
  editFormulaBtn.hidden = true;
  cleanup.addListener(editFormulaBtn, "click", () => {
    const obj = getSelectedObject();
    if (obj?.kind === "formula") openFormulaEditor(obj);
  });
  fontStyleRow.append(boldBtn, italicBtn, editFormulaBtn);
  fontCard.append(fontHdr, fontStepper, fontStyleRow);

  inspector.append(
    textColorCtrl.el,
    fontCard,
    strokeColorCtrl.el,
    fillColorCtrl.el,
    strokeCard
  );

  body.append(stageWrap, inspector);

  const resizeGrip = createHtml(doc, "div", "zsn-is-resize-grip");
  resizeGrip.title = "拖动调整编辑浮窗大小";
  studio.append(header, toolbar, body, resizeGrip);

  const host = doc.body || doc.documentElement;
  host.append(backdrop, studio);

  // ── Word-Style Formula Drawer Rendering ───────────────────────────────────────
  const updateFormulaPreview = () => {
    fdMathPreview.update();
  };

  const applyTemplateToFormula = (template: string) => {
    if (fdMathPreview.applyTemplate(template)) return;
    const start = formulaInput.selectionStart ?? formulaInput.value.length;
    const end = formulaInput.selectionEnd ?? formulaInput.value.length;
    const next = applyMathTemplate(formulaInput.value, start, end, template);
    formulaInput.value = next.value;
    formulaInput.focus();
    try {
      formulaInput.setSelectionRange(next.selectionStart, next.selectionEnd);
    } catch {}
    updateFormulaPreview();
  };

  const renderFormulaSymbols = () => {
    fdSymTabs.replaceChildren();
    for (const group of MATH_SYMBOL_GROUPS) {
      const tab = createHtml(doc, "button", "zsn-is-fd-tab");
      tab.type = "button";
      tab.textContent = group.label;
      tab.classList.toggle("zsn-active", group.id === activeSymbolGroupId);
      tab.addEventListener("mousedown", e => e.preventDefault());
      tab.addEventListener("click", () => {
        activeSymbolGroupId = group.id;
        renderFormulaSymbols();
      });
      fdSymTabs.appendChild(tab);
    }

    fdSymGrid.replaceChildren();
    const cur = MATH_SYMBOL_GROUPS.find(g => g.id === activeSymbolGroupId) || MATH_SYMBOL_GROUPS[0];
    if (!cur) return;
    for (const sym of cur.items) {
      const btn = createHtml(doc, "button", "zsn-is-fd-sym-btn");
      btn.type = "button";
      btn.textContent = sym.glyph;
      btn.title = `${sym.label} (${sym.latex.trim()})`;
      btn.addEventListener("mousedown", e => e.preventDefault());
      btn.addEventListener("click", () => applyTemplateToFormula(sym.latex));
      fdSymGrid.appendChild(btn);
    }
  };

  const renderFormulaStructures = () => {
    fdStructRow.replaceChildren();
    for (const cat of MATH_STRUCTURE_CATEGORIES) {
      const btn = createHtml(doc, "button", "zsn-is-fd-struct-btn");
      btn.type = "button";
      btn.classList.toggle("zsn-active", cat.id === activeStructureId);
      const badge = createHtml(doc, "span", "zsn-is-fd-struct-badge");
      badge.textContent = cat.badge;
      const lbl = createHtml(doc, "span", "zsn-is-fd-struct-label");
      lbl.textContent = cat.label;
      btn.append(badge, lbl);
      btn.addEventListener("mousedown", e => e.preventDefault());
      btn.addEventListener("click", () => {
        activeStructureId = cat.id;
        renderFormulaStructures();
      });
      fdStructRow.appendChild(btn);
    }

    fdStructTray.replaceChildren();
    const cur = MATH_STRUCTURE_CATEGORIES.find(c => c.id === activeStructureId) || MATH_STRUCTURE_CATEGORIES[0];
    if (!cur) return;
    for (const tpl of cur.items) {
      const chip = createHtml(doc, "button", "zsn-is-fd-tpl-btn");
      chip.type = "button";
      chip.title = `${tpl.label} (${tpl.template.replace(/\$[12]/g, "□")})`;
      const preview = createHtml(doc, "span", "zsn-is-fd-tpl-preview");
      preview.textContent = tpl.preview;
      const lbl = createHtml(doc, "span", "zsn-is-fd-tpl-label");
      lbl.textContent = tpl.label;
      chip.append(preview, lbl);
      chip.addEventListener("mousedown", e => e.preventDefault());
      chip.addEventListener("click", () => applyTemplateToFormula(tpl.template));
      fdStructTray.appendChild(chip);
    }
  };

  renderFormulaSymbols();
  renderFormulaStructures();

  // ── Helper Functions ──────────────────────────────────────────────────────────
  const getScene = (): ImageScene | null => history?.current ?? null;
  const getSelectedObject = (): ImageSceneObject | null =>
    getScene()?.objects.find(o => o.id === selectedId) ?? null;

  const getEffectiveStyle = (): ImageObjectStyle =>
    getSelectedObject()?.style ?? defaultStyleForTool(activeTool, activeStyle);

  const measureStage = () => {
    const rect = stageWrap.getBoundingClientRect();
    stageW = Math.max(1, Math.floor(rect.width));
    stageH = Math.max(1, Math.floor(rect.height));
  };

  const scheduleDraw = () => {
    if (rafId !== null) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      drawCanvas();
    });
  };

  const ensureFormulaRendered = (obj: ImageFormulaObject, resizeBox = false) => {
    const fs = obj.style.fontSize ?? 26;
    const color = obj.style.textColor ?? "#1d1d1f";
    const key = formulaKey(obj.latex, fs, color);
    const cached = formulaCache.get(key);
    if (cached) {
      if (resizeBox) {
        obj.w = Math.max(32, Math.round(cached.width / 2));
        obj.h = Math.max(20, Math.round(cached.height / 2));
      }
      return;
    }
    void rasterizeFormula(doc, obj.latex, fs, color, 2).then(rendered => {
      formulaCache.set(key, rendered);
      if (resizeBox && history) {
        const live = history.current.objects.find(o => o.id === obj.id);
        if (live && live.kind === "formula") {
          live.w = Math.max(32, Math.round(rendered.width / 2));
          live.h = Math.max(20, Math.round(rendered.height / 2));
        }
      }
      scheduleDraw();
    });
  };

  const prefetchAllFormulas = () => {
    const scene = getScene();
    if (!scene) return;
    for (const obj of scene.objects) {
      if (obj.kind === "formula") ensureFormulaRendered(obj, false);
    }
  };

  const screenToScene = (clientX: number, clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - view.tx) / view.scale,
      y: (clientY - rect.top - view.ty) / view.scale,
    };
  };

  const screenPoint = (clientX: number, clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const fitToStage = () => {
    const scene = getScene();
    if (!scene) return;
    measureStage();
    const pad = 42;
    const availW = Math.max(120, stageW - pad * 2);
    const availH = Math.max(120, stageH - pad * 2);
    const scale = Math.min(availW / scene.width, availH / scene.height, 2);
    view = {
      scale: Math.max(0.15, scale),
      tx: (stageW - scene.width * scale) / 2,
      ty: (stageH - scene.height * scale) / 2,
    };
    zoomPct.textContent = `${Math.round(view.scale * 100)}%`;
    scheduleDraw();
  };

  const zoomAt = (factor: number, cx?: number, cy?: number) => {
    if (!stageW || !stageH) measureStage();
    const px = cx ?? stageW / 2;
    const py = cy ?? stageH / 2;
    const nextScale = Math.max(0.15, Math.min(5, view.scale * factor));
    const ratio = nextScale / view.scale;
    view = {
      scale: nextScale,
      tx: px - (px - view.tx) * ratio,
      ty: py - (py - view.ty) * ratio,
    };
    zoomPct.textContent = `${Math.round(view.scale * 100)}%`;
    scheduleDraw();
  };

  const drawCanvas = () => {
    const scene = getScene();
    if (!scene || !baseImage) return;
    if (!stageW || !stageH) measureStage();
    const dpr = Math.min(win.devicePixelRatio || 1, 2);
    const pxW = Math.round(stageW * dpr);
    const pxH = Math.round(stageH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageW, stageH);

    // Draw artboard + scene in scene coordinates
    ctx.save();
    ctx.translate(view.tx, view.ty);
    ctx.scale(view.scale, view.scale);
    ctx.save();
    ctx.shadowColor = "rgba(15, 23, 42, 0.16)";
    ctx.shadowBlur = 18 / view.scale;
    ctx.shadowOffsetY = 5 / view.scale;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, scene.width, scene.height);
    ctx.restore();

    ctx.drawImage(baseImage, 0, 0, scene.width, scene.height);
    const list = canvasAction?.kind === "draw"
      ? [...scene.objects, canvasAction.obj]
      : scene.objects;
    renderSceneObjects(ctx, list, formulaCache, editingTextId);
    ctx.restore();

    const sel = getSelectedObject();
    if (sel && sel.id !== editingTextId) {
      renderSelectionOverlay(ctx, sel, view);
    }
    if (activeGuides.length) {
      renderAlignmentGuides(ctx, activeGuides, view);
    }
  };

  const commitSceneMutation = (mutator: (scene: ImageScene) => void) => {
    if (!history) return;
    const next = cloneScene(history.current);
    mutator(next);
    history.push(next);
    prefetchAllFormulas();
    syncUI();
    scheduleDraw();
  };

  const updateStyle = (patch: Partial<ImageObjectStyle>, pushHistory = true) => {
    activeStyle = { ...activeStyle, ...patch };
    const sel = getSelectedObject();
    if (!sel || !history) {
      syncInspector();
      return;
    }
    const fontSizeChanged = patch.fontSize !== undefined && patch.fontSize !== sel.style.fontSize;
    if (pushHistory) {
      commitSceneMutation(scene => {
        const target = scene.objects.find(o => o.id === sel.id);
        if (!target) return;
        const prevSize = target.style.fontSize ?? (target.kind === "formula" ? 26 : 22);
        target.style = { ...target.style, ...patch };
        if (fontSizeChanged && patch.fontSize && target.kind === "formula") {
          const ratio = patch.fontSize / Math.max(8, prevSize);
          target.w = Math.max(32, Math.round(target.w * ratio));
          target.h = Math.max(20, Math.round(target.h * ratio));
          ensureFormulaRendered(target, true);
        }
      });
    } else {
      sel.style = { ...sel.style, ...patch };
      if (sel.kind === "formula") ensureFormulaRendered(sel, fontSizeChanged);
      scheduleDraw();
      syncInspector();
    }
  };

  const applyCustomFontSize = (rawValue: number, pushHistory: boolean) => {
    const nextSize = clampFontSize(rawValue);
    fontSizeInput.value = String(nextSize);
    updateStyle({ fontSize: nextSize }, pushHistory);
  };

  const closeFormulaDrawer = () => {
    fdMathPreview.closeInlineEditor(false);
    editingFormulaId = null;
    formulaDrawer.hidden = true;
    if (activeTool === "formula") {
      activeTool = "select";
      canvas.style.cursor = "default";
    }
    syncUI();
  };

  const setActiveTool = (tool: ActiveTool) => {
    commitInlineText();
    activeTool = tool;
    if (tool === "formula") {
      editingFormulaId = null;
      fdTitle.textContent = "插入公式";
      fdEditPill.hidden = true;
      formulaApplyBtn.textContent = "↵ 添加公式";
      formulaDrawer.hidden = false;
      updateFormulaPreview();
      formulaInput.focus();
    } else if (!editingFormulaId) {
      formulaDrawer.hidden = true;
    }
    canvas.style.cursor = tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
    syncUI();
  };

  const syncInspector = () => {
    const sel = getSelectedObject();
    const style = getEffectiveStyle();
    const isText = sel?.kind === "text" || (!sel && activeTool === "text");
    const isFormula = sel?.kind === "formula" || (!sel && activeTool === "formula");
    const isLine = sel?.kind === "shape" && isPointShape(sel.shape);

    textColorCtrl.el.hidden = !(isText || isFormula);
    fontCard.hidden = !(isText || isFormula);
    boldBtn.hidden = isFormula;
    italicBtn.hidden = isFormula;
    editFormulaBtn.hidden = !(sel?.kind === "formula");
    fillColorCtrl.el.hidden = Boolean(
      isLine ||
      (sel?.kind === "shape" && (sel.shape === "freehand" || sel.shape === "brace-left" || sel.shape === "brace-right"))
    );

    strokeColorCtrl.sync(style.stroke);
    fillColorCtrl.sync(style.fill);
    textColorCtrl.sync(style.textColor ?? (isFormula ? "#1d1d1f" : "#ef4444"));
    for (const [w, btn] of widthBtns) btn.classList.toggle("zsn-active", style.strokeWidth === w);
    for (const [d, btn] of dashBtns) btn.classList.toggle("zsn-active", style.dash === d);
    if (doc.activeElement !== fontSizeInput) {
      fontSizeInput.value = String(style.fontSize ?? (isFormula ? 26 : 22));
    }
    boldBtn.classList.toggle("zsn-active", Boolean(style.bold));
    italicBtn.classList.toggle("zsn-active", Boolean(style.italic));
    const pct = Math.round((style.opacity ?? 1) * 100);
    opSlider.value = String(pct);
    opValue.textContent = `${pct}%`;
  };

  const syncUI = () => {
    const sel = getSelectedObject();
    undoBtn.disabled = !history?.canUndo;
    redoBtn.disabled = !history?.canRedo;
    resetBtn.disabled = !(getScene()?.objects.length);
    objActions.hidden = !sel;

    const isShapeActive = ALL_SHAPES.some(s => s.kind === activeTool);
    selectToolBtn.classList.toggle("zsn-active", activeTool === "select");
    arrowQuickBtn.classList.toggle("zsn-active", activeTool === "arrow");
    highlightQuickBtn.classList.toggle("zsn-active", activeTool === "highlight");
    textToolBtn.classList.toggle("zsn-active", activeTool === "text");
    formulaToolBtn.classList.toggle("zsn-active", activeTool === "formula" || !formulaDrawer.hidden);
    snapToggleBtn.classList.toggle("zsn-active", snapEnabled);
    snapToggleBtn.setAttribute("aria-pressed", String(snapEnabled));
    shapeToolBtn.classList.toggle("zsn-active", isShapeActive && activeTool !== "arrow" && activeTool !== "highlight");
    for (const btn of Array.from(shapePopover.querySelectorAll<HTMLButtonElement>(".zsn-is-shape-item"))) {
      btn.classList.toggle("zsn-active", btn.dataset.shape === activeTool);
    }
    syncInspector();
  };

  // ── Inline Text Editing ───────────────────────────────────────────────────────
  const openInlineText = (obj: ImageTextObject) => {
    editingTextId = obj.id;
    selectedId = obj.id;
    formulaDrawer.hidden = true;
    const rect = canvas.getBoundingClientRect();
    const stageRect = stageWrap.getBoundingClientRect();
    const x = rect.left - stageRect.left + view.tx + obj.x * view.scale;
    const y = rect.top - stageRect.top + view.ty + obj.y * view.scale;
    const w = Math.max(100, obj.w * view.scale);
    const h = Math.max(38, obj.h * view.scale);
    textOverlay.hidden = false;
    Object.assign(textOverlay.style, {
      left: `${Math.round(x)}px`,
      top: `${Math.round(y)}px`,
      width: `${Math.round(w)}px`,
      height: `${Math.round(h)}px`,
      fontSize: `${Math.max(12, Math.round((obj.style.fontSize ?? 22) * view.scale))}px`,
      fontWeight: obj.style.bold ? "700" : "400",
      fontStyle: obj.style.italic ? "italic" : "normal",
      color: obj.style.textColor ?? "#ef4444",
    });
    textOverlay.value = obj.text;
    textOverlay.focus();
    textOverlay.select();
    scheduleDraw();
  };

  const commitInlineText = (cancel = false) => {
    if (!editingTextId) return;
    const id = editingTextId;
    editingTextId = null;
    const nextText = textOverlay.value;
    textOverlay.hidden = true;
    if (!cancel && history) {
      const existing = history.current.objects.find(o => o.id === id) as ImageTextObject | undefined;
      if (existing) {
        if (!nextText.trim()) {
          commitSceneMutation(scene => {
            scene.objects = scene.objects.filter(o => o.id !== id);
          });
          if (selectedId === id) selectedId = null;
        } else if (nextText !== existing.text) {
          commitSceneMutation(scene => {
            const target = scene.objects.find(o => o.id === id) as ImageTextObject | undefined;
            if (target) target.text = nextText;
          });
        }
      }
    }
    syncUI();
    scheduleDraw();
  };

  // ── Formula Drawer Edit / Apply ───────────────────────────────────────────────
  const openFormulaEditor = (obj: ImageFormulaObject) => {
    commitInlineText(false);
    editingFormulaId = obj.id;
    selectedId = obj.id;
    fdTitle.textContent = "编辑公式";
    fdEditPill.hidden = false;
    formulaApplyBtn.textContent = "↵ 更新公式";
    formulaDrawer.hidden = false;
    formulaInput.value = obj.latex;
    updateFormulaPreview();
    syncUI();
    formulaInput.focus();
    formulaInput.select();
  };

  const applyFormulaFromDrawer = async () => {
    const raw = formulaInput.value.trim();
    const scene = getScene();
    if (!raw || !scene) {
      formulaInput.focus();
      return;
    }
    const existing = editingFormulaId
      ? (scene.objects.find(o => o.id === editingFormulaId && o.kind === "formula") as ImageFormulaObject | undefined)
      : undefined;
    const style = existing?.style ?? defaultStyleForTool("formula", activeStyle);
    const fs = style.fontSize ?? 26;
    const color = style.textColor ?? "#1d1d1f";
    const rendered = await rasterizeFormula(doc, raw, fs, color, 2);
    formulaCache.set(formulaKey(raw, fs, color), rendered);

    if (existing) {
      commitSceneMutation(s => {
        const target = s.objects.find(o => o.id === existing.id) as ImageFormulaObject | undefined;
        if (target) {
          target.latex = raw;
          target.w = Math.max(36, Math.round(rendered.width / 2));
          target.h = Math.max(22, Math.round(rendered.height / 2));
        }
      });
    } else {
      const w = Math.max(44, Math.round(rendered.width / 2));
      const h = Math.max(26, Math.round(rendered.height / 2));
      const newObj: ImageFormulaObject = {
        id: createObjectId(),
        kind: "formula",
        latex: raw,
        x: Math.round((scene.width - w) / 2),
        y: Math.round((scene.height - h) / 2),
        w,
        h,
        rotation: 0,
        style,
      };
      commitSceneMutation(s => { s.objects.push(newObj); });
      selectedId = newObj.id;
    }
    fdMathPreview.closeInlineEditor(false);
    editingFormulaId = null;
    formulaInput.value = "";
    formulaDrawer.hidden = true;
    activeTool = "select";
    canvas.style.cursor = "default";
    fdMathPreview.update();
    syncUI();
    scheduleDraw();
  };

  // ── Object Actions ────────────────────────────────────────────────────────────
  const deleteSelected = () => {
    if (!selectedId || !history) return;
    const id = selectedId;
    selectedId = null;
    commitSceneMutation(s => { s.objects = s.objects.filter(o => o.id !== id); });
  };

  const duplicateSelected = () => {
    const sel = getSelectedObject();
    if (!sel) return;
    const copy: ImageSceneObject = JSON.parse(JSON.stringify(sel));
    copy.id = createObjectId();
    moveObject(copy, 18, 18);
    commitSceneMutation(s => { s.objects.push(copy); });
    selectedId = copy.id;
    syncUI();
    scheduleDraw();
  };

  const reorderSelected = (delta: 1 | -1) => {
    if (!selectedId || !history) return;
    const idx = history.current.objects.findIndex(o => o.id === selectedId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= history.current.objects.length) return;
    commitSceneMutation(s => {
      const [item] = s.objects.splice(idx, 1);
      if (item) s.objects.splice(nextIdx, 0, item);
    });
  };

  // ── Window Bounds & Lifecycle ─────────────────────────────────────────────────
  const getSafeViewport = () => {
    const vw = win.innerWidth || 1280;
    const vh = win.innerHeight || 820;
    const deckTop = Math.round(doc.getElementById("tabs-deck")?.getBoundingClientRect?.().top ?? 0);
    const minTop = Math.max(12, Math.min(deckTop || 12, 80));
    return { vw, vh, minTop };
  };

  const applyStudioRect = (left: number, top: number, w: number, h: number, bounds = getSafeViewport()) => {
    const width = Math.max(660, Math.min(w, bounds.vw - 24));
    const height = Math.max(460, Math.min(h, bounds.vh - bounds.minTop - 16));
    const x = Math.max(12, Math.min(left, bounds.vw - width - 12));
    const y = Math.max(bounds.minTop, Math.min(top, bounds.vh - height - 12));
    studio.style.transform = "";
    Object.assign(studio.style, {
      left: `${Math.round(x)}px`,
      top: `${Math.round(y)}px`,
      width: `${Math.round(width)}px`,
      height: `${Math.round(height)}px`,
    });
  };

  const clearEnterAnim = () => {
    if (enterAnimTimer !== null) {
      clearTimeout(enterAnimTimer);
      enterAnimTimer = null;
    }
    studio.classList.remove("zsn-is-entering");
  };

  const finishWinDrag = () => {
    if (!winDrag) return;
    if (winDragRafId !== null) {
      win.cancelAnimationFrame?.(winDragRafId);
      winDragRafId = null;
      flushWinDragFrame();
    }
    const d = winDrag;
    winDrag = null;
    if (d.mode === "move") {
      studio.style.left = `${Math.round(d.left + d.curDx)}px`;
      studio.style.top = `${Math.round(d.top + d.curDy)}px`;
      studio.style.transform = "";
    } else {
      measureStage();
      scheduleDraw();
    }
    studio.classList.remove("zsn-is-dragging");
  };

  const cancelWinDrag = () => {
    if (winDragRafId !== null) {
      win.cancelAnimationFrame?.(winDragRafId);
      winDragRafId = null;
    }
    winDrag = null;
    studio.style.transform = "";
    studio.classList.remove("zsn-is-dragging");
  };

  const closeInternal = (notifyCancel: boolean) => {
    commitInlineText(true);
    clearEnterAnim();
    cancelWinDrag();
    shapePopover.hidden = true;
    fdMathPreview.closeInlineEditor(false);
    formulaDrawer.hidden = true;
    editingFormulaId = null;
    canvasAction = null;
    activeGuides = [];
    if (rafId !== null) {
      win.cancelAnimationFrame?.(rafId);
      rafId = null;
    }
    const prevToken = session?.token;
    session = null;
    originalBytes = null;
    baseImage = null;
    history = null;
    selectedId = null;
    openState = false;
    committing = false;
    confirmBtn.disabled = false;
    confirmBtn.textContent = "✓ 确认修改";
    studio.hidden = true;
    backdrop.hidden = true;
    if (notifyCancel && prevToken) callbacks.onCancel(prevToken);
  };

  const commitAndSave = async () => {
    if (committing || !session || !history || !baseImage || !originalBytes) return;
    commitInlineText(false);
    committing = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = "保存中…";
    try {
      const pngBytes = await exportSceneToPngBytes(doc, baseImage, history.current, originalBytes);
      const ok = await callbacks.onCommit(session.token, pngBytes);
      if (ok) closeInternal(false);
    } finally {
      if (openState) {
        committing = false;
        confirmBtn.disabled = false;
        confirmBtn.textContent = "✓ 确认修改";
      }
    }
  };

  // ── Event Listeners ───────────────────────────────────────────────────────────
  cleanup.addListener(selectToolBtn, "click", () => setActiveTool("select"));
  cleanup.addListener(shapeToolBtn, "click", e => {
    e.stopPropagation();
    shapePopover.hidden = !shapePopover.hidden;
    if (shapePopover.hidden) setActiveTool(lastShapeTool);
  });
  cleanup.addListener(arrowQuickBtn, "click", () => setActiveTool("arrow"));
  cleanup.addListener(highlightQuickBtn, "click", () => setActiveTool("highlight"));
  cleanup.addListener(textToolBtn, "click", () => setActiveTool("text"));
  cleanup.addListener(formulaToolBtn, "click", () => {
    if (!formulaDrawer.hidden && !editingFormulaId) closeFormulaDrawer();
    else setActiveTool("formula");
  });
  cleanup.addListener(snapToggleBtn, "click", () => {
    snapEnabled = !snapEnabled;
    if (!snapEnabled && activeGuides.length) {
      activeGuides = [];
      scheduleDraw();
    }
    syncUI();
  });

  cleanup.addListener(undoBtn, "click", () => {
    if (!history?.undo()) return;
    selectedId = null;
    prefetchAllFormulas();
    syncUI();
    scheduleDraw();
  });
  cleanup.addListener(redoBtn, "click", () => {
    if (!history?.redo()) return;
    selectedId = null;
    prefetchAllFormulas();
    syncUI();
    scheduleDraw();
  });
  cleanup.addListener(resetBtn, "click", () => {
    const scene = getScene();
    if (!scene || !scene.objects.length) return;
    selectedId = null;
    commitSceneMutation(s => { s.objects = []; });
  });
  cleanup.addListener(cancelBtn, "click", () => closeInternal(true));
  cleanup.addListener(confirmBtn, "click", () => { void commitAndSave(); });

  cleanup.addListener(upLayerBtn, "click", () => reorderSelected(1));
  cleanup.addListener(downLayerBtn, "click", () => reorderSelected(-1));
  cleanup.addListener(dupBtn, "click", () => duplicateSelected());
  cleanup.addListener(delBtn, "click", () => deleteSelected());

  cleanup.addListener(zoomOutBtn, "click", () => zoomAt(0.85));
  cleanup.addListener(zoomInBtn, "click", () => zoomAt(1.18));
  cleanup.addListener(zoomFitBtn, "click", () => fitToStage());

  // Custom numeric font-size input + stepper
  cleanup.addListener(fontDecBtn, "click", () => {
    const cur = getEffectiveStyle().fontSize ?? 22;
    applyCustomFontSize(cur - 2, true);
  });
  cleanup.addListener(fontIncBtn, "click", () => {
    const cur = getEffectiveStyle().fontSize ?? 22;
    applyCustomFontSize(cur + 2, true);
  });
  cleanup.addListener(fontSizeInput, "input", () => {
    const n = Number(fontSizeInput.value);
    if (Number.isFinite(n) && n >= FONT_SIZE_MIN && n <= FONT_SIZE_MAX) {
      updateStyle({ fontSize: Math.round(n) }, false);
    }
  });
  cleanup.addListener(fontSizeInput, "change", () => {
    applyCustomFontSize(Number(fontSizeInput.value), true);
  });
  cleanup.addListener(fontSizeInput, "keydown", ev => {
    const e = ev as KeyboardEvent;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      applyCustomFontSize(Number(fontSizeInput.value), true);
      fontSizeInput.blur();
    }
  });

  // Formula drawer controls
  cleanup.addListener(formulaInput, "input", () => updateFormulaPreview());
  cleanup.addListener(formulaInput, "keydown", ev => {
    const e = ev as KeyboardEvent;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      void applyFormulaFromDrawer();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFormulaDrawer();
    }
  });
  cleanup.addListener(fdClearBtn, "mousedown", e => e.preventDefault());
  cleanup.addListener(fdClearBtn, "click", () => {
    formulaInput.value = "";
    updateFormulaPreview();
    formulaInput.focus();
  });
  cleanup.addListener(formulaApplyBtn, "click", () => { void applyFormulaFromDrawer(); });
  cleanup.addListener(fdCloseBtn, "click", () => closeFormulaDrawer());

  // Inline textarea IME + commit
  cleanup.addListener(textOverlay, "compositionstart", () => { imeComposing = true; });
  cleanup.addListener(textOverlay, "compositionend", () => { imeComposing = false; });
  cleanup.addListener(textOverlay, "keydown", ev => {
    const e = ev as KeyboardEvent;
    if (imeComposing || e.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      commitInlineText(true);
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      e.stopPropagation();
      commitInlineText(false);
    }
  });
  cleanup.addListener(textOverlay, "blur", () => commitInlineText(false));

  // Close shapes popover on outside click inside studio
  cleanup.addListener(studio, "mousedown", ev => {
    if (!shapePopover.hidden && !(ev.target as Element)?.closest?.(".zsn-is-shape-wrap")) {
      shapePopover.hidden = true;
    }
  });

  // Canvas pointer interactions
  cleanup.addListener(canvas, "mousedown", ev => {
    const e = ev as MouseEvent;
    if (!openState || !history) return;
    commitInlineText(false);
    shapePopover.hidden = true;
    studio.focus();

    if (e.button === 1 || (e.button === 0 && spacePanning)) {
      e.preventDefault();
      canvasAction = { kind: "pan", startX: e.clientX, startY: e.clientY, startTx: view.tx, startTy: view.ty };
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();

    const spt = screenToScene(e.clientX, e.clientY);
    const scr = screenPoint(e.clientX, e.clientY);

    if (activeTool === "select") {
      const sel = getSelectedObject();
      if (sel) {
        const handle = hitTestHandle(sel, scr, view, 10);
        if (handle) {
          canvasAction = {
            kind: "resize",
            id: sel.id,
            handle,
            startObj: JSON.parse(JSON.stringify(sel)),
            snapshot: cloneScene(history.current),
            moved: false,
          };
          return;
        }
      }
      const hit = hitTestObject(history.current, spt, 8, view.scale);
      selectedId = hit?.id ?? null;
      syncUI();
      scheduleDraw();
      if (hit) {
        // Also allow immediately resizing when clicking directly on an unselected object's border!
        const borderHandle = hitTestHandle(hit, scr, view, 8);
        if (borderHandle && borderHandle !== "rotate") {
          canvas.style.cursor = getHandleCursor(borderHandle, hit.rotation);
          canvasAction = {
            kind: "resize",
            id: hit.id,
            handle: borderHandle,
            startObj: JSON.parse(JSON.stringify(hit)),
            snapshot: cloneScene(history.current),
            moved: false,
          };
          return;
        }
        canvas.style.cursor = "move";
        canvasAction = {
          kind: "move",
          id: hit.id,
          startScene: spt,
          snapshot: cloneScene(history.current),
          moved: false,
        };
      }
      return;
    }

    if (activeTool === "text") {
      const style = defaultStyleForTool("text", activeStyle);
      const newText: ImageTextObject = {
        id: createObjectId(),
        kind: "text",
        x: Math.round(spt.x),
        y: Math.round(spt.y),
        w: 180,
        h: 44,
        rotation: 0,
        text: "点击输入文字",
        style,
      };
      commitSceneMutation(s => { s.objects.push(newText); });
      activeTool = "select";
      canvas.style.cursor = "default";
      syncUI();
      openInlineText(newText);
      return;
    }

    if (activeTool === "formula") {
      formulaDrawer.hidden = false;
      formulaInput.focus();
      return;
    }

    const shape = activeTool as ImageShapeKind;
    const style = defaultStyleForTool(shape, activeStyle);
    const obj: ImageShapeObject = {
      id: createObjectId(),
      kind: "shape",
      shape,
      x: spt.x,
      y: spt.y,
      w: 1,
      h: 1,
      rotation: 0,
      style,
      points: isPointShape(shape)
        ? [{ x: spt.x, y: spt.y }, { x: spt.x, y: spt.y }]
        : shape === "freehand"
          ? [{ x: spt.x, y: spt.y }]
          : undefined,
    };
    canvasAction = { kind: "draw", obj, startScene: spt };
    scheduleDraw();
  });

  cleanup.addListener(canvas, "dblclick", ev => {
    const e = ev as MouseEvent;
    if (!openState || !history) return;
    const spt = screenToScene(e.clientX, e.clientY);
    const hit = hitTestObject(history.current, spt, 10, view.scale);
    if (!hit) return;
    if (hit.kind === "text") openInlineText(hit);
    else if (hit.kind === "formula") openFormulaEditor(hit);
  });

  cleanup.addListener(stageWrap, "wheel", ev => {
    const e = ev as WheelEvent;
    if (!openState) return;
    if ((e.target as Element)?.closest?.(".zsn-is-formula-drawer")) return;
    e.preventDefault();
    e.stopPropagation();
    commitInlineText(false);
    const rect = canvas.getBoundingClientRect();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    zoomAt(factor, e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });

  // 120fps GPU Window Move & rAF Resize
  const startWindowDrag = (mode: "move" | "resize", e: MouseEvent) => {
    e.preventDefault();
    clearEnterAnim();
    const r = studio.getBoundingClientRect();
    const bounds = getSafeViewport();
    winDrag = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      left: r.left,
      top: r.top,
      w: r.width,
      h: r.height,
      vw: bounds.vw,
      vh: bounds.vh,
      minTop: bounds.minTop,
      curDx: 0,
      curDy: 0,
      pendingX: e.clientX,
      pendingY: e.clientY,
    };
    studio.classList.add("zsn-is-dragging");
  };

  cleanup.addListener(header, "mousedown", ev => {
    const e = ev as MouseEvent;
    if (e.button !== 0 || (e.target as Element)?.closest?.("button")) return;
    startWindowDrag("move", e);
  });
  cleanup.addListener(resizeGrip, "mousedown", ev => {
    const e = ev as MouseEvent;
    if (e.button !== 0) return;
    startWindowDrag("resize", e);
  });

  const flushWinDragFrame = () => {
    const d = winDrag;
    if (!d) return;
    const rawDx = d.pendingX - d.startX;
    const rawDy = d.pendingY - d.startY;
    if (d.mode === "move") {
      // Clamp purely with cached numbers + GPU translate3d: ZERO reflow, ZERO canvas redraw!
      const clampedX = Math.max(12, Math.min(d.left + rawDx, d.vw - d.w - 12));
      const clampedY = Math.max(d.minTop, Math.min(d.top + rawDy, d.vh - d.h - 12));
      d.curDx = Math.round(clampedX - d.left);
      d.curDy = Math.round(clampedY - d.top);
      studio.style.transform = `translate3d(${d.curDx}px, ${d.curDy}px, 0)`;
    } else {
      const nextW = Math.max(660, Math.min(d.w + rawDx, d.vw - d.left - 12));
      const nextH = Math.max(460, Math.min(d.h + rawDy, d.vh - d.top - 12));
      studio.style.width = `${Math.round(nextW)}px`;
      studio.style.height = `${Math.round(nextH)}px`;
      measureStage();
      scheduleDraw();
    }
  };

  cleanup.addListener(win, "mousemove", ev => {
    const e = ev as MouseEvent;
    if (winDrag) {
      winDrag.pendingX = e.clientX;
      winDrag.pendingY = e.clientY;
      if (winDragRafId === null) {
        winDragRafId = win.requestAnimationFrame(() => {
          winDragRafId = null;
          flushWinDragFrame();
        });
      }
      return;
    }
    const act = canvasAction;
    if (!act || !history) return;
    if (act.kind === "pan") {
      canvas.style.cursor = "grabbing";
      view = { ...view, tx: act.startTx + (e.clientX - act.startX), ty: act.startTy + (e.clientY - act.startY) };
      scheduleDraw();
      return;
    }
    const spt = screenToScene(e.clientX, e.clientY);
    if (act.kind === "move") {
      const dx = spt.x - act.startScene.x;
      const dy = spt.y - act.startScene.y;
      if (Math.hypot(dx, dy) > 1) act.moved = true;
      const orig = act.snapshot.objects.find(o => o.id === act.id);
      const cur = history.current.objects.find(o => o.id === act.id);
      if (orig && cur) {
        const moved: ImageSceneObject = JSON.parse(JSON.stringify(orig));
        moveObject(moved, dx, dy);
        if (snapEnabled && !e.altKey) {
          const snap = computeMoveSnap(history.current, moved, view.scale, 6);
          if (snap.dx || snap.dy) moveObject(moved, snap.dx, snap.dy);
          activeGuides = snap.guides;
        } else {
          activeGuides = [];
        }
        Object.assign(cur, moved);
        scheduleDraw();
      }
    } else if (act.kind === "resize") {
      act.moved = true;
      canvas.style.cursor = act.handle === "rotate"
        ? "grabbing"
        : getHandleCursor(act.handle, act.startObj.rotation);
      let updated = resizeObjectByHandle(act.startObj, act.handle, spt, e.shiftKey);
      if (snapEnabled && !e.altKey && !e.shiftKey) {
        const snap = computeResizeSnap(history.current, updated, act.handle, view.scale, 6);
        updated = snap.obj;
        activeGuides = snap.guides;
      } else {
        activeGuides = [];
      }
      const idx = history.current.objects.findIndex(o => o.id === act.id);
      if (idx >= 0) {
        history.current.objects[idx] = updated;
        scheduleDraw();
      }
    } else if (act.kind === "draw") {
      const obj = act.obj;
      if (obj.shape === "freehand") {
        obj.points!.push(spt);
      } else if (isPointShape(obj.shape)) {
        obj.points![1] = spt;
      } else {
        const dx = spt.x - act.startScene.x;
        const dy = spt.y - act.startScene.y;
        const side = e.shiftKey ? Math.max(Math.abs(dx), Math.abs(dy)) : 0;
        const w = side ? Math.sign(dx || 1) * side : dx;
        const h = side ? Math.sign(dy || 1) * side : dy;
        obj.x = w < 0 ? act.startScene.x + w : act.startScene.x;
        obj.y = h < 0 ? act.startScene.y + h : act.startScene.y;
        obj.w = Math.abs(w);
        obj.h = Math.abs(h);
      }
      scheduleDraw();
    }
  }, true);

  // Live hover cursor on canvas (shows directional resize cursors on borders/handles & move cursor on objects)
  cleanup.addListener(canvas, "mousemove", ev => {
    if (!openState || !history || canvasAction || winDrag || spacePanning) return;
    if (activeTool !== "select") {
      canvas.style.cursor = activeTool === "text" ? "text" : "crosshair";
      return;
    }
    const e = ev as MouseEvent;
    const scr = screenPoint(e.clientX, e.clientY);
    const sel = getSelectedObject();
    if (sel) {
      const handle = hitTestHandle(sel, scr, view, 10);
      if (handle) {
        canvas.style.cursor = getHandleCursor(handle, sel.rotation);
        return;
      }
    }
    const spt = screenToScene(e.clientX, e.clientY);
    const hit = hitTestObject(history.current, spt, 8, view.scale);
    if (hit) {
      const borderHandle = hitTestHandle(hit, scr, view, 8);
      canvas.style.cursor = borderHandle && borderHandle !== "rotate"
        ? getHandleCursor(borderHandle, hit.rotation)
        : "move";
    } else {
      canvas.style.cursor = "default";
    }
  });

  cleanup.addListener(win, "mouseup", () => {
    if (winDrag) {
      finishWinDrag();
      return;
    }
    const act = canvasAction;
    if (!act || !history) return;
    canvasAction = null;
    if (activeGuides.length) {
      activeGuides = [];
      scheduleDraw();
    }
    canvas.style.cursor = activeTool === "select" ? "default" : activeTool === "text" ? "text" : "crosshair";

    if (act.kind === "move" || act.kind === "resize") {
      if (act.moved) {
        const next = cloneScene(history.current);
        history.reset(act.snapshot);
        history.push(next);
        syncUI();
      }
    } else if (act.kind === "draw") {
      const obj = act.obj;
      if (obj.shape === "freehand" && obj.points) {
        obj.points = simplifyPoints(obj.points, 1.5);
      }
      const b = getObjectBounds(obj);
      if (b.w >= 4 || b.h >= 4) {
        obj.x = b.x;
        obj.y = b.y;
        obj.w = Math.max(4, b.w);
        obj.h = Math.max(4, b.h);
        commitSceneMutation(s => { s.objects.push(obj); });
        selectedId = obj.id;
        if (obj.shape !== "freehand") {
          activeTool = "select";
          canvas.style.cursor = "default";
        }
        syncUI();
      }
      scheduleDraw();
    }
  }, true);

  // Scoped keyboard shortcuts while studio is open
  cleanup.addListener(win, "keydown", ev => {
    if (!openState) return;
    const e = ev as KeyboardEvent;
    const t = e.target as HTMLElement | null;
    const inField = Boolean(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable));
    if (e.isComposing || e.keyCode === 229) return;

    if (e.key === " " && !inField) {
      e.preventDefault();
      spacePanning = true;
      canvas.style.cursor = "grab";
      return;
    }
    if (e.key === "Escape") {
      if (!inField) {
        e.preventDefault();
        e.stopPropagation();
        if (!shapePopover.hidden) shapePopover.hidden = true;
        else if (!formulaDrawer.hidden) closeFormulaDrawer();
        else if (selectedId) { selectedId = null; syncUI(); scheduleDraw(); }
        else closeInternal(true);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !inField) {
      e.preventDefault();
      e.stopPropagation();
      void commitAndSave();
      return;
    }
    if (inField) return;

    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) {
      e.preventDefault(); e.stopPropagation();
      undoBtn.click();
    } else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) {
      e.preventDefault(); e.stopPropagation();
      redoBtn.click();
    } else if ((e.ctrlKey || e.metaKey) && k === "d" && selectedId) {
      e.preventDefault(); e.stopPropagation();
      duplicateSelected();
    } else if ((e.ctrlKey || e.metaKey) && k === "0") {
      e.preventDefault(); e.stopPropagation();
      fitToStage();
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
      e.preventDefault(); e.stopPropagation();
      deleteSelected();
    } else if (k === "v" && !e.ctrlKey && !e.metaKey) {
      setActiveTool("select");
    } else if (k === "t" && !e.ctrlKey && !e.metaKey) {
      setActiveTool("text");
    } else if (k === "f" && !e.ctrlKey && !e.metaKey) {
      setActiveTool("formula");
    } else if (selectedId && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      commitSceneMutation(s => {
        const target = s.objects.find(o => o.id === selectedId);
        if (target) moveObject(target, dx, dy);
      });
    }
  }, true);

  cleanup.addListener(win, "keyup", ev => {
    if ((ev as KeyboardEvent).key === " ") {
      spacePanning = false;
      canvas.style.cursor = activeTool === "select" ? "default" : activeTool === "text" ? "text" : "crosshair";
    }
  }, true);

  cleanup.addListener(studio, "animationend", clearEnterAnim);

  cleanup.addListener(win, "blur", () => {
    if (winDrag) finishWinDrag();
  });

  cleanup.addListener(win, "resize", () => {
    if (!openState) return;
    const r = studio.getBoundingClientRect();
    applyStudioRect(r.left, r.top, r.width, r.height);
    measureStage();
    scheduleDraw();
  });

  // ── Public API ────────────────────────────────────────────────────────────────
  async function open(nextSession: ImageEditSession, _anchorRect?: DOMRect | null) {
    if (openState && session?.token !== nextSession.token) {
      closeInternal(true);
    }
    const embedded = readPngScene(nextSession.bytes);
    const cleanBytes = embedded ? embedded.originalBytes : nextSession.bytes;
    const cleanMime = embedded ? embedded.scene.originalMime : (nextSession.mime || "image/png");
    const img = await decodeImageFromBytes(win, cleanBytes, cleanMime);

    const w = img.naturalWidth || img.width || 800;
    const h = img.naturalHeight || img.height || 600;
    const initialScene = embedded
      ? cloneScene(embedded.scene)
      : createEmptyScene(w, h, cleanMime);

    session = nextSession;
    originalBytes = cleanBytes;
    baseImage = img;
    history = new SceneHistory(initialScene, 40);
    selectedId = null;
    activeTool = "select";
    openState = true;
    modePill.textContent = embedded ? `已恢复 ${initialScene.objects.length} 项标注` : "无损可再编辑";
    dimLabel.textContent = `${w} × ${h}`;

    backdrop.hidden = false;
    studio.hidden = false;
    clearEnterAnim();
    studio.classList.add("zsn-is-entering");
    enterAnimTimer = setTimeout(clearEnterAnim, 180);
    const bounds = getSafeViewport();
    const initW = Math.min(980, Math.round(bounds.vw * 0.84));
    const initH = Math.min(680, Math.round(bounds.vh * 0.82));
    applyStudioRect((bounds.vw - initW) / 2, (bounds.vh - initH) / 2, initW, initH, bounds);

    prefetchAllFormulas();
    syncUI();
    fitToStage();
    studio.focus();
  }

  return {
    open,
    close: () => closeInternal(true),
    isOpen: () => openState,
    destroy() {
      closeInternal(false);
      cleanup.runAll();
    },
  };
}
