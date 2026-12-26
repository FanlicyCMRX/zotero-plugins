# Zotero Side Notes

为 **Zotero 7–10** 打造的左侧原生伴读笔记工作区插件。

## 解决的问题

在 Zotero 中精读论文时，右侧边栏往往同时承载笔记编辑器与 AI 对话插件（如 Awesome GPT），导致两者互斥、频繁切换与视觉割裂；同时原生 LaTeX 公式易因单击展开源码、删除繁琐，手写总结也难以快速溯源到 PDF 原文。**Zotero Side Notes** 将笔记工作区独立至阅读器左侧，实现「左笔记 · 中论文 · 右 AI」三栏同屏协同。

## 核心特性

- **左笔记 · 中论文 · 右 AI 三栏协同 + 磁吸浮空窗口**：支持按住笔记顶栏拖出为**自由缩放的浮空窗口**（默认常置顶），鼠标拖回左侧识别区自动呈现液态玻璃磁吸预览并吸附停靠；独立适配原生阅读器与 Ethereal Style，不依赖第三方美化插件。
- **原生 `<note-editor>` 与 Better Notes 深度兼容**：直接复用 Zotero 原生笔记编辑器，完整保留富文本、增量同步与 Better Notes 增强能力；支持全库笔记按文库目录树快速检索、按论文自动绑定子笔记或固定 Better Notes 主笔记（Main Note）。
- **可视化 LaTeX 公式助手与无源码干扰编辑**：笔记工具栏原生集成 `Σ` 公式入口，内置常用数学符号与 Word 风格结构模板；优化公式交互体验——单击精准定位光标不误触源码、双击公式重新打开编辑面板原位替换、光标位于公式右侧按 `Backspace` 一键整块删除。
- **笔记总结一键回链原文 PDF / 选段**：在笔记中选中总结文字（含多条列表与混合批注段）即浮现「链接原文」胶囊，采用 Zotero 原生跳转链接格式，一键关联当前 PDF 页码或选中原文段落。
- **笔记 ↔ AI 双向划词联动**：
  - **笔记划词同步 AI**：在笔记中划词自动在 Awesome GPT 输入框上方生成官方风格引用卡片，支持按住 `Alt` 累加多段片段连同精准 LaTeX 一并提问；
  - **AI 回答光标处精准写入**：支持一键将 AI 回答或划词内容插入笔记上次光标处，完整保留标题、列表、表格、代码与行内/块级公式。
- **安全可逆、无损卸载**：不修改 Zotero 程序文件与数据库结构；禁用或卸载时自动同步保存笔记，并彻底清理 DOM、样式、事件监听与插件配置。

## 安装方法

1. 从 [GitHub Releases](https://github.com/FanlicyCMRX/zotero-plugins/releases) 下载最新版本的 `zotero-side-notes.xpi`（或本地构建 `release/zotero-side-notes.xpi`）。
2. 打开 Zotero → 菜单栏 **工具 (Tools) → 插件 (Plugins)**。
3. 点击右上角齿轮图标 → **Install Plugin From File...** → 选择 `zotero-side-notes.xpi`。
4. 打开任意一篇 PDF 论文，左侧伴读笔记栏会自动展开；未安装 Ethereal Style 时，可点击 **PDF 工具栏左上角（侧边栏图标旁）的伴读笔记按钮**，或在收起后点击**阅读器左边缘展开把手**一键展开/收起（若装有 Style 竖向边栏，则自动无缝融合至左侧竖栏）。

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `Alt + Shift + N` | 展开 / 折叠左侧伴读笔记栏 |
| `Alt + M` / `Ctrl + Shift + M` | 呼出原生公式框 / 配合顶栏 `∑` 浮动公式助手快速点选符号与结构插入行内或块级 LaTeX 公式 |
| `Ctrl + Shift + I` | 将右侧栏当前选中的文本一键写入左侧笔记 |

## 本地开发与构建

```powershell
npm install
npm run typecheck
npm test
npm run build
```

构建完成后，可直接安装 `release/zotero-side-notes.xpi`。
