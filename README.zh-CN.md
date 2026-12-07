<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### 面向所有应用的开源内购与订阅基础设施（RevenueCat 开源替代方案）

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[免费开始使用 RevenueDot Cloud](https://app.revenuedot.app/signup)** · [文档](https://revenuedot.app/docs) · [定价](https://revenuedot.app/pricing) · [与 RevenueCat 对比](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## 什么是 RevenueDot？

**RevenueDot** 是一套完整的开源应用内购（IAP）与订阅后端，覆盖 **App Store、Google Play、Stripe、Web 支付**，内置可视化付费墙编辑器（Paywalls）、A/B 实验、Customer Center、43 张收入分析图表、36 个第三方集成与 MCP 服务器。

- **兼容现有 RevenueCat SDK（一行代码迁移）：** 如果你已经集成 RevenueCat，只需修改一行 `proxyURL`，无需重写购买代码、无需替换 SDK、不丢失订阅用户。
- **新应用直接安装 RevenueDot SDK：** 支持 iOS、Android、React Native / Expo、Flutter、Web、Capacitor、Unity、KMP 与 Cordova（MIT 开源协议）。
- **费用封顶：** RevenueDot Cloud Pro **月收入 $10,000 以内免费**，超出部分仅收 **0.5%**，**每月最高封顶 $999**（对比 RevenueCat 超过 $2,500 即收全额 1% 且无上限）。
- **完全开源，随时导出：** 服务端采用 AGPL-3.0 开源协议，支持 Docker + PostgreSQL 自托管，一条命令即可将完整项目与数据在 Cloud 和自托管之间迁移。

## 30 秒快速开始

**1. 从 RevenueCat 迁移（一行代码）：**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // 保持不变
```

**2. Docker 一键自托管：**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
```

**3. 接入 AI 编程助手（Claude Code / Cursor / ChatGPT MCP）：**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## 价格对比（美元/月）

| 月追踪收入 | RevenueDot Pro | RevenueCat | 每月节省 |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999（封顶）** | $2,500 | $1,501 |
| $1,000,000 | **$999（封顶）** | $10,000 | $9,001 |

完整英文文档与架构细节请见 [README.md](README.md) 与 [revenuedot.app/docs](https://revenuedot.app/docs)。如果对你有帮助，欢迎点亮右上角 **Star**！
