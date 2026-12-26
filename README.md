# Zotero Plugins

由 [FanlicyCMRX](https://github.com/FanlicyCMRX) 维护的 Zotero 7–10 插件合集。每个插件位于独立子目录中，可单独构建、测试与发布。

## 插件列表

| 插件 | 目录 | 简介 | 下载 |
| --- | --- | --- | --- |
| **Zotero Side Notes** | [`zotero-side-notes/`](./zotero-side-notes) | 解决 Zotero 阅读论文时右侧笔记与 AI 对话窗口互斥、频繁切换与视觉割裂的痛点。提供可磁吸停靠或自由浮空的左侧原生伴读笔记工作区（兼容 Better Notes 与 Awesome GPT），支持 AI 问答光标处写入与双向划词联动、可视化 LaTeX 公式编辑（双击修改、整块删除）及笔记要点一键回链原文 PDF。 | [Releases](https://github.com/FanlicyCMRX/zotero-plugins/releases) |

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
git tag zotero-side-notes-v0.6.2
git push origin zotero-side-notes-v0.6.2
```

## License

本项目采用 [MIT License](./LICENSE) 开源。
