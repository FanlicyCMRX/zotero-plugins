# Zotero Plugins

由 [FanlicyCMRX](https://github.com/FanlicyCMRX) 维护的 Zotero 7–10 插件合集。每个插件位于独立子目录中，可单独构建、测试与发布。

## 插件列表

| 插件 | 目录 | 简介 | 下载 |
| --- | --- | --- | --- |
| **Zotero Side Notes** | [`zotero-side-notes/`](./zotero-side-notes) | **v2.0.0 正式版**（[独立发布仓库](https://github.com/FanlicyCMRX/zotero-side-notes) · [中文社区插件页](https://zotero-chinese.com/plugins/FanlicyCMRX/zotero-side-notes)）：左侧原生伴读笔记工作区（支持 Zotero 7–11），集成 Word 式可视化 LaTeX 光标直改、按需预热公式截图识别 OCR、Word 原生 OMML 公式复制、Word 式插图排版、智能双笔记分屏与高亮代码块（含 TCAD/DFT）。 | [Releases](https://github.com/FanlicyCMRX/zotero-side-notes/releases) |

![Zotero Side Notes 实机效果演示](./zotero-side-notes/docs/assets/demo-workflow.gif)

## 安装方法

1. 前往本仓库的 [Releases](https://github.com/FanlicyCMRX/zotero-plugins/releases) 页面，下载对应插件的 `.xpi` 文件。
2. 打开 Zotero → **工具 (Tools) → 插件 (Plugins)**。
3. 点击右上角齿轮图标 → **Install Plugin From File...** → 选择下载的 `.xpi` 文件安装。

## 本地开发与构建

进入对应插件目录执行即可，例如：

```bash
cd zotero-side-notes
npm install
npm run typecheck
npm test
npm run build
```

构建产物会生成在对应插件的 `release/` 目录下。

## 发布新版本（GitHub Actions）

推送对应插件的标签即可自动触发构建并发布 Release（附带 `.xpi` 安装包）：

```bash
git tag zotero-side-notes-v1.0.0
git push origin zotero-side-notes-v1.0.0
```

## License

本项目采用 [MIT License](./LICENSE) 开源。
