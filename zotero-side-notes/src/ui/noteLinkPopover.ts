/**
 * Apple-frosted Floating "Link to PDF / PDF Selection" Popover (`#zsn-note-link-popover`).
 * Appears unobtrusively above selected text in the left `<note-editor>` so users can
 * turn their own paraphrased summary into a native Zotero clickable PDF link in 1 click.
 * Mounted in the parent chrome document using translated iframe+range client coordinates.
 * 100% lossless cleanup via CleanupManager.
 */

import type { NoteLinkPopoverHandle, PdfLinkTarget, SelectionViewportRect } from "../types";
import { CleanupManager } from "../lifecycle/cleanupManager";
import { createHtml, createSvgIcon } from "../utils";

export function createNoteLinkPopover(win: any): NoteLinkPopoverHandle {
  const doc: Document = win.document;
  const cleanup = new CleanupManager();

  const popover = createHtml(doc, "div", "zsn-note-link-popover");
  popover.id = "zsn-note-link-popover";
  popover.hidden = true;
  popover.setAttribute("role", "toolbar");
  popover.setAttribute("aria-label", "链接原文");
  cleanup.addDom(popover);

  const btn = createHtml(doc, "button", "zsn-note-link-btn");
  btn.type = "button";

  const iconWrap = createHtml(doc, "span", "zsn-note-link-icon");
  iconWrap.appendChild(
    createSvgIcon(
      doc,
      [
        "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
        "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
      ],
      13,
      "2"
    )
  );

  const labelEl = createHtml(doc, "span", "zsn-note-link-label");
  btn.append(iconWrap, labelEl);
  popover.appendChild(btn);
  (doc.body || doc.documentElement).appendChild(popover);

  let activeHandler: (() => Promise<void>) | null = null;
  let busy = false;
  let showToken = 0;

  const hide = () => {
    showToken++;
    popover.hidden = true;
    activeHandler = null;
  };
  cleanup.add(hide);

  // Preserve the <note-editor> ProseMirror selection when clicking the link pill!
  cleanup.addListener(btn, "mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  cleanup.addListener(btn, "click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy || !activeHandler) return;
    const fn = activeHandler;
    const token = showToken;
    busy = true;
    btn.disabled = true;
    try {
      await fn();
    } finally {
      busy = false;
      btn.disabled = false;
      // Only hide if no newer selection re-opened the popover while awaiting fn().
      if (token === showToken) hide();
    }
  });

  cleanup.addListener(
    doc,
    "mousedown",
    (e) => {
      if (!popover.hidden && !popover.contains(e.target as Node)) hide();
    },
    true
  );
  cleanup.addListener(
    doc,
    "keydown",
    (e) => {
      if (!popover.hidden && (e as KeyboardEvent).key === "Escape") hide();
    },
    true
  );
  cleanup.addListener(win, "resize", hide);
  cleanup.addListener(win, "blur", hide);

  return {
    show(rect: SelectionViewportRect, target: PdfLinkTarget, onLink: () => Promise<void>) {
      showToken++;
      activeHandler = onLink;
      labelEl.textContent = target.label;
      btn.classList.toggle("zsn-link-selection", target.mode === "selection");
      btn.title =
        target.mode === "selection"
          ? "将笔记中选中的总结文字链接到右侧 PDF 中当前选中的原文段落"
          : "将笔记中选中的总结文字链接到当前阅读的 PDF 页面";

      popover.hidden = false;
      const vw = win.innerWidth || doc.documentElement?.clientWidth || 1200;
      const vh = win.innerHeight || doc.documentElement?.clientHeight || 800;
      const deckTop = Math.round(doc.getElementById("tabs-deck")?.getBoundingClientRect?.().top ?? 0);
      const minTop = Math.max(8, Math.min(deckTop, Math.floor(vh * 0.3)));
      const popRect = popover.getBoundingClientRect();
      const w = popRect.width || 168;
      const h = popRect.height || 32;

      const centerX = (rect.left + rect.right) / 2 - w / 2;
      const left = Math.max(8, Math.min(centerX, Math.max(8, vw - w - 8)));
      const aboveTop = rect.top - h - 8;
      const belowTop = rect.bottom + 8;
      const top =
        aboveTop >= minTop
          ? aboveTop
          : Math.max(minTop, Math.min(belowTop, Math.max(minTop, vh - h - 8)));

      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    },
    hide,
    destroy() {
      cleanup.runAll();
    },
  };
}
