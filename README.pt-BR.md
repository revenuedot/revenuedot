<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### A alternativa open source ao RevenueCat para compras in-app e assinaturas

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <strong>Português (Brasil)</strong>
</p>

**[Comece grátis no RevenueDot Cloud](https://app.revenuedot.app/signup)** · [Documentação](https://revenuedot.app/docs) · [Preços](https://revenuedot.app/pricing) · [Comparar com o RevenueCat](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## O que é o RevenueDot?

O **RevenueDot** é um backend open source para compras in-app e assinaturas na **App Store, Google Play, Stripe e web**. Ele inclui editor visual de paywalls, experimentos A/B, Customer Center, 43 gráficos de receita, 36 integrações e um servidor MCP.

- **Compatível com o SDK do RevenueCat (1 linha de código):** apps que já usam o SDK do RevenueCat continuam com ele e mudam só o `proxyURL`. Nada de reescrever o código de compras, e nenhum assinante é perdido.
- **Apps novos instalam o SDK do RevenueDot:** para iOS, Android, React Native / Expo, Flutter, web, Capacitor, Unity, KMP e Cordova, sob licença MIT.
- **Cobrança com teto:** o RevenueDot Cloud Pro custa **$0 até $10,000 de receita por mês**, depois **0.5%** sobre o que passar disso, **nunca mais que $999 por mês** (o RevenueCat cobra 1% de toda a receita a partir de $2,500 por mês, sem teto).
- **100% open source, portável a qualquer momento:** o servidor é AGPL-3.0 e pode ser auto-hospedado com Docker + PostgreSQL. Um único comando move um projeto entre o Cloud e o seu próprio servidor, nos dois sentidos.

## Início rápido em 30 segundos

**1. Migrar do RevenueCat (mantendo seu SDK, 1 linha):**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // sem alterações
```

**2. Ou auto-hospedar a stack completa com Docker + Postgres:**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
# Dashboard: http://localhost:5173 · API: http://localhost:3000
```

**3. Ou conectar Claude Code / Cursor / ChatGPT via MCP (38 ferramentas, OAuth 2.1):**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## Comparação de preços (USD/mês)

| Receita mensal | RevenueDot Pro | RevenueCat | Economia mensal |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999 (teto)** | $2,500 | $1,501 |
| $1,000,000 | **$999 (teto)** | $10,000 | $9,001 |

O plano Enterprise tem preço sob consulta, a partir de $50,000 por ano ([fale com vendas](https://revenuedot.app/contact-sales)). Desenvolver e testar é grátis, sem cartão; você cadastra um cartão quando o app entra em produção.

A documentação completa e a arquitetura estão no [README.md](README.md) em inglês e em [revenuedot.app/docs](https://revenuedot.app/docs).
