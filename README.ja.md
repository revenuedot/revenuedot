<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### オープンソースのアプリ内課金・サブスクリプション基盤（RevenueCat 代替）

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <strong>日本語</strong> · <a href="README.es.md">Español</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[RevenueDot Cloud を無料で始める](https://app.revenuedot.app/signup)** · [ドキュメント](https://revenuedot.app/docs) · [料金](https://revenuedot.app/pricing) · [RevenueCat との比較](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## RevenueDot とは？

**RevenueDot** は、App Store・Google Play・Stripe・Web 課金をひとつのコードベースで管理できるオープンソースの課金・サブスクリプション基盤です。ペイウォールエディタ、A/B テスト、Customer Center、43 種類の収益チャート、36 種類の外部連携、MCP サーバーを標準搭載しています。

- **既存の RevenueCat SDK と互換（1 行で移行）：** すでに RevenueCat を導入済みのアプリは `proxyURL` を 1 行設定するだけでバックエンドを切り替えられます。課金コードの書き換えは不要です。
- **月額上限 $999：** RevenueDot Cloud Pro は **月間売上 $10,000 まで無料**、超過分は **0.5%**、**上限 $999/月**（RevenueCat は $2,500 超過で全額の 1%、上限なし）。
- **オープンソース & セルフホスト対応：** サーバーは AGPL-3.0、SDK は MIT ライセンス。Docker + PostgreSQL でセルフホストでき、データも 1 コマンドでエクスポート可能です。

## 30 秒クイックスタート

**1. RevenueCat からの移行（1 行）：**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // そのまま利用可能
```

**2. Docker でセルフホスト：**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
```

**3. AI コーディングエージェント（MCP サーバー）を接続：**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## 料金比較（月額 USD）

| 月間売上 | RevenueDot Pro | RevenueCat | 毎月の削減額 |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999（上限）** | $2,500 | $1,501 |
| $1,000,000 | **$999（上限）** | $10,000 | $9,001 |

詳細は [README.md](README.md) および [revenuedot.app/docs](https://revenuedot.app/docs) をご覧ください。
