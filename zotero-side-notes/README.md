# Zotero Side Notes（左侧原生伴读笔记栏）

为 **Zotero 7–10** 打造的轻量级伴读笔记插件，解决阅读论文时「右侧 AI 分析栏与笔记栏互斥、反复切换复制粘贴、视觉割裂」的痛点，并深度兼容 **Better Notes** 与 **Awesome GPT**。

## 核心特性

- **左笔记 · 中论文 · 右 AI 三栏伴读 + 拖拽浮空窗口**：支持按住笔记顶栏拖动随时脱离为**自由缩放的浮空窗口**（默认常置顶于 Zotero 上方），拖回左侧边缘自动显示磁吸预览并吸附回侧栏；可在 **Zotero 设置 → Side Notes** 中随时调节常置顶、磁吸、公式默认模式与双向 AI 联动开关。
- **100% 复用原生 `<note-editor>` 与 Better Notes**：直接挂载 Zotero 原生笔记编辑器，完整保留富文本、PDF 批注拖拽回链、增量同步与 Better Notes 编辑器增强；支持一键切换**当前论文子笔记**或固定 **Better Notes 主笔记（Main Note）** 跨论文汇总记录。
- **笔记总结一键链接原文 PDF / 原文段落**：在笔记中选中自己概括的文字，自动浮动「链接原文」胶囊——若 PDF 中未选中文字则一键链接当前阅读的 PDF 页面，若已在 PDF 中选中段落则精准链接到该段原文，采用 100% Zotero 原生跳转链接格式（点击直接显示「转至指定页 / 断开链接」）。
- **双向划词联动（笔记 ↔ AI）**：
  - **笔记划词自动同步右侧 AI**：在左侧笔记中划词，自动在右侧 Awesome GPT 输入框上方生成与官方风格一致的「笔记选中文本」通栏引用行；**按住 `Alt` 划词可累加多段笔记片段（`2 项` / `3 项`，支持折叠、逐条移除或一键清空）**；取消划词自动收回，输入问题回车即可连同精准 LaTeX 公式一起发送；
  - **AI 内部划词写入笔记**：在右侧 Awesome GPT 回答中划词，自动原生嵌入官方选区工具条（`↙ 笔记`），零遮挡、自动对齐 KaTeX 公式边界、完整保留标题/列表/表格/代码与行内/块级公式渲染。
- **100% 无损启用 / 禁用 / 卸载**：不修改 Zotero 程序文件与数据库结构；禁用或卸载时自动先 `saveSync()` 保存笔记，再彻底清理所有 DOM、样式表、监听器与插件自有配置。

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
