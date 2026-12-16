# TopoMind

> 可漫游的拓扑知识大脑 —— 把你的想法、笔记与知识关系，铺在一张可自由缩放漫游的画布上。

<p align="center">
  <img src="./docs/images/fig1.png" alt="TopoMind 可缩放漫游的关系画布" width="860">
</p>

## 这是什么

TopoMind 是一款**本地数据优先**的桌面知识管理应用。不同于线性文档或纯树形文件夹，它把知识组织在一张可缩放、可漫游的关系画布上：节点是知识卡片，连线表达关系，你可以从一个主题自由浏览到与之关联的其他内容。

- 图数据与文档保存在本机 SQLite，离线可编辑
- 附件与卡片图片统一托管到腾讯云 COS，需自行配置 COS 凭据；离线时这部分内容不可用
- 面向个人知识沉淀、主题研究与思路梳理

## 功能特性

- **漫游画布**：可缩放平移的关系画布，节点自由布局，从全局把握知识结构
- **知识库与文档**：多知识库管理，富文本 / Markdown 文档编辑，卡片化展示
- **容器节点**：节点内可内嵌白板（Excalidraw）、流程图与结构化知识卡片
- **内置 AI 助手**：可自行配置模型，辅助整理与生成内容，改动需你确认后才应用；支持对本地知识库提问
- **本地数据 + 云端附件**：SQLite 是图数据与文档的单一真源；附件字节统一存放在腾讯云 COS（必选，需配置密钥或临时密钥服务）
- **插件扩展**：内置插件机制，能力可扩展
- **跨平台**：提供 Windows / macOS / Linux 桌面安装包

## 界面预览

<p align="center">
  <img src="./docs/images/fig2.png" alt="知识库主页" width="860">
</p>

<p align="center">
  <img src="./docs/images/fig3.png" alt="知识卡片详情，可内嵌流程图" width="860">
</p>

<p align="center">
  <img src="./docs/images/fig4.png" alt="内置 AI 助手，预览后确认应用" width="860">
</p>

## 下载安装

前往 [Releases 页面](https://github.com/miscmo/topomind/releases) 下载对应系统的安装包：

- Windows：NSIS 安装程序 / zip
- macOS：dmg / zip
- Linux：AppImage / deb

> 提示：早期版本安装包尚未完成代码签名，Windows / macOS 首次打开可能出现安全提示，属正常现象，可选择继续运行。

## 从源码运行

前置要求：较新的 Node.js LTS 与 npm。

```bash
npm install      # 安装依赖
npm run dev      # 启动开发模式（自动打开应用窗口）
npm run build    # 生产构建
```

## 技术栈

Electron · React 19 · TypeScript · Vite · Tailwind CSS · React Flow · Blocknote / Tiptap · Excalidraw · SQLite

## 项目状态

本项目处于**早期预览阶段**，功能与界面仍在快速迭代，可能存在不稳定或未完成的部分。欢迎试用与反馈。

## 许可

<!-- 待补充：选择并添加 LICENSE 文件后，在此声明开源协议 -->
