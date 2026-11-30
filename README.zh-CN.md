<div align="center">

<img src="assets/logo.svg" alt="Antigravity Usage & Speed Monitor Logo" width="84" />

# Antigravity Usage & Speed Monitor（只读监控个人 Fork 版）

> **GPL-3.0 修改声明**：本仓库 Fork 自 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)（`v1.5.5`），于 `2026-11-26` 裁剪修改，仅保留本地只读监控能力用于个人自用。已彻底移除多账号登录与切号、CloudCode 透明反代与上下文窗口 Hook、CDP 窗口注入与启动项/注册表改写、宿主语言包、跨端会话迁移、外部配置自动写入，以及 GitHub 云端同步与自更新功能；运行时 100% 离线只读、零对外网络请求。

Google Antigravity 的本地只读用量、速率、上下文与配额监控插件，无外部 npm 依赖。

[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-3b82f6?style=flat-square)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0%20npm%20%E4%BE%9D%E8%B5%96-10b981?style=flat-square)](#本地开发)

[English](README.md) · 简体中文

</div>

---

## 功能

- **实时指标与 10 类上下文构成**：统计单步输出速度（`tok/s`）、首字延迟（`TTFT`）、会话均速、等效费用、缓存命中率，以及主代理/子代理/Swarm 的 10 通道上下文占用拆解。
- **配额池监控**：通过本机 Language Server 回环 RPC 只读查询 `Gemini`、`Gemini 4 Argon`、`Gemini 4 Carbon` 及 `Claude & GPT` 配额池的 5 小时/每周余量、重置倒计时与预占估算（后端 180 秒缓存且后台轮询不强刷上游，点击刷新或按 `R` 可立即强刷）。
- **调用明细与历史用量**：提供「按步查看 / 按模型汇总」排序表格、LOESS 拟合曲线、异常/压缩行高亮、趋势折线与 `>90` 天日历热力图，以及模型 / 项目 / 会话排行。
- **报表导出与外观偏好**：支持导出多工作表 `.xlsx` 与 Markdown 汇总、简体中文 / English 切换、Modern UI、字号/主题色调整及 JSON 配置备份导入。
- **100% 离线只读**：离线读取本地 SQLite + WAL、`annotations/*.pbtxt`、`transcript.jsonl` 与随包 [`pricing-catalog.json`](pricing-catalog.json)，不外连第三方接口，不修改宿主二进制或自动写入外部配置（仅在手动执行 `cli-statusline.mjs --install` 时写入 CLI `statusLine` 配置）。

---

## 安装与使用

插件目录名需保持为 `usage-monitor`，**无需运行 `npm install`**。

```bash
git clone https://github.com/yaaaaaak/antigravity-usage-monitor.git ~/.gemini/config/plugins/usage-monitor
```

1. **Sidecar 辅助栏模式**（宿主启用 Sidecar 时）：
   - 在 **Customizations → Installed** 中启用 `usage-monitor`，即可在右侧辅助栏打开监控面板（[`sidecar.json`](sidecars/panel/sidecar.json)）。
2. **独立 Web 面板模式**（推荐用于 CLI / 无头服务器 / 浏览器访问）：
   ```bash
   node sidecars/panel/standalone.mjs --port 8787
   # 浏览器访问 http://127.0.0.1:8787（远程场景可用 ssh -L 8787:127.0.0.1:8787 user@host 转发）
   ```
   - 绑定非回环地址（如 `--host 0.0.0.0`）时必须同时传入 `--token <密钥>`（或设置 `USAGE_MONITOR_STANDALONE_TOKEN`）。
   - 支持 `--data-dir`、`--app-data-dir`、`--gemini-dir`、`--ls-addr` 与 `--csrf-token`。
3. **Antigravity CLI `statusLine`（可选，手动启用）**：
   - 如需在终端底栏显示单行 ANSI 状态条，可手动执行 `node sidecars/panel/cli-statusline.mjs --install`（支持 `--style pill|bar|compact`、`--preset compact|balanced|full`、`--json`）。

---

## 本地开发

前后端代码采用纯 Node.js ESM 及轻量响应式组件与增量 DOM 修补内核（`defineComponent` + `domPatch`）编写，**无外部 npm 依赖**（建议使用 Node.js 22.5+ 以使用内置 `node:sqlite`）。

```bash
cd sidecars/panel

# 修改 src/ 下源码后重新构建 app.js 与 styles.css
npm run build

# 运行单元测试与集成测试
npm test
```

## 开源协议

基于 [GNU General Public License v3.0](LICENSE) 开源。
