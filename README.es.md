<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### La alternativa open-source a RevenueCat para compras in-app y suscripciones

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <strong>Español</strong> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[Empieza gratis en RevenueDot Cloud](https://app.revenuedot.app/signup)** · [Documentación](https://revenuedot.app/docs) · [Precios](https://revenuedot.app/pricing) · [Comparar con RevenueCat](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## ¿Qué es RevenueDot?

**RevenueDot** es el backend open-source para compras in-app y suscripciones en **App Store, Google Play, Stripe y web**. Incluye editor visual de paywalls, experimentos A/B, Customer Center, 43 gráficos de ingresos, 36 integraciones y servidor MCP.

- **Compatible con el SDK de RevenueCat (1 línea de código):** Conserva tu SDK actual y cambia solo `proxyURL` sin reescribir la lógica de compras.
- **Facturación con tope mensual:** RevenueDot Cloud Pro cuesta **$0 hasta $10,000/mes**, luego **0.5%** sobre el excedente con un **tope máximo de $999/mes** (frente al 1% sin límite de RevenueCat desde $2,500/mes).
- **100% open-source y exportable:** Servidor AGPL-3.0 y SDKs MIT para iOS, Android, React Native/Expo, Flutter, Web, Unity, Capacitor, KMP y Cordova. Autoalojable con Docker + PostgreSQL.

## Inicio rápido en 30 segundos

**1. Migrar desde RevenueCat (1 línea):**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // sin cambios
```

**2. Autoalojar con Docker:**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
```

**3. Conectar tu agente de IA por MCP (38 herramientas, OAuth 2.1):**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## Comparativa de precios (USD/mes)

| Ingresos mensuales | RevenueDot Pro | RevenueCat | Ahorro mensual |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999 (tope)** | $2,500 | $1,501 |
| $1,000,000 | **$999 (tope)** | $10,000 | $9,001 |

Consulta la documentación completa en [README.md](README.md) y [revenuedot.app/docs](https://revenuedot.app/docs).
