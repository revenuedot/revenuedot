<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### Die Open-Source-Alternative zu RevenueCat für In-App-Käufe und Abos

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.ko.md">한국어</a> · <strong>Deutsch</strong> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[Kostenlos mit RevenueDot Cloud starten](https://app.revenuedot.app/signup)** · [Dokumentation](https://revenuedot.app/docs) · [Preise](https://revenuedot.app/pricing) · [Vergleich mit RevenueCat](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## Was ist RevenueDot?

**RevenueDot** ist ein Open-Source-Backend für In-App-Käufe und Abos über **App Store, Google Play, Stripe und Web**. Mit dabei: ein visueller Paywall-Editor, A/B-Experimente, Customer Center, 43 Umsatz-Charts, 36 Integrationen und ein MCP-Server.

- **Kompatibel mit dem RevenueCat-SDK (eine Zeile Code):** Apps, die bereits das RevenueCat-SDK ausliefern, behalten es und ändern nur `proxyURL`. Kein Kaufcode muss neu geschrieben werden, kein Abonnent geht verloren.
- **Neue Apps installieren das RevenueDot-SDK:** für iOS, Android, React Native / Expo, Flutter, Web, Capacitor, Unity, KMP und Cordova, unter MIT-Lizenz.
- **Gedeckelte Kosten:** RevenueDot Cloud Pro kostet **$0 bis $10,000 Umsatz im Monat**, danach **0.5%** auf den Umsatz darüber, **höchstens $999 im Monat** (RevenueCat verlangt ab $2,500 im Monat 1% des gesamten Umsatzes, ohne Obergrenze).
- **Vollständig Open Source, jederzeit wechselbar:** Der Server steht unter AGPL-3.0 und lässt sich mit Docker + PostgreSQL selbst hosten. Ein einziger Befehl verschiebt ein Projekt zwischen Cloud und eigenem Server, in beide Richtungen.

## Schnellstart in 30 Sekunden

**1. Von RevenueCat wechseln (bestehendes SDK behalten, 1 Zeile):**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // unverändert
```

**2. Oder den kompletten Stack mit Docker + Postgres selbst hosten:**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
# Dashboard: http://localhost:5173 · API: http://localhost:3000
```

**3. Oder Claude Code / Cursor / ChatGPT per MCP anbinden (38 Tools, OAuth 2.1):**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## Preisvergleich (USD/Monat)

| Monatsumsatz | RevenueDot Pro | RevenueCat | Ersparnis pro Monat |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999 (Obergrenze)** | $2,500 | $1,501 |
| $1,000,000 | **$999 (Obergrenze)** | $10,000 | $9,001 |

Enterprise wird individuell angeboten, ab $50,000 pro Jahr ([Vertrieb kontaktieren](https://revenuedot.app/contact-sales)). Entwickeln und Testen sind kostenlos, ohne Kreditkarte; die Karte hinterlegst du erst beim Livegang.

Die vollständige Dokumentation und die Architektur findest du im englischen [README.md](README.md) und unter [revenuedot.app/docs](https://revenuedot.app/docs).
