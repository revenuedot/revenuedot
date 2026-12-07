<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### L’alternative open source à RevenueCat pour les achats intégrés et les abonnements

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <strong>Français</strong> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[Commencer gratuitement sur RevenueDot Cloud](https://app.revenuedot.app/signup)** · [Documentation](https://revenuedot.app/docs) · [Tarifs](https://revenuedot.app/pricing) · [Comparer avec RevenueCat](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## Qu’est-ce que RevenueDot ?

**RevenueDot** est un backend open source pour les achats intégrés et les abonnements sur **App Store, Google Play, Stripe et le web**. Il inclut un éditeur visuel de paywalls, des tests A/B, un Customer Center, 43 graphiques de revenus, 36 intégrations et un serveur MCP.

- **Compatible avec le SDK RevenueCat (une ligne de code) :** les apps qui intègrent déjà le SDK RevenueCat le gardent et changent seulement `proxyURL`. Aucun code d’achat à réécrire, aucun abonné perdu.
- **Les nouvelles apps installent le SDK RevenueDot :** pour iOS, Android, React Native / Expo, Flutter, le web, Capacitor, Unity, KMP et Cordova, sous licence MIT.
- **Facture plafonnée :** RevenueDot Cloud Pro coûte **$0 jusqu’à $10,000 de revenus par mois**, puis **0.5%** sur la part au-delà, **jamais plus de $999 par mois** (RevenueCat prélève 1% de la totalité des revenus dès $2,500 par mois, sans plafond).
- **Entièrement open source, réversible à tout moment :** le serveur est sous AGPL-3.0 et s’auto-héberge avec Docker + PostgreSQL. Une seule commande déplace un projet entre le Cloud et votre propre serveur, dans les deux sens.

## Démarrage en 30 secondes

**1. Migrer depuis RevenueCat (en gardant votre SDK, 1 ligne) :**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // inchangé
```

**2. Ou auto-héberger toute la stack avec Docker + Postgres :**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
# Dashboard: http://localhost:5173 · API: http://localhost:3000
```

**3. Ou connecter Claude Code / Cursor / ChatGPT via MCP (38 outils, OAuth 2.1) :**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## Comparaison des tarifs (USD/mois)

| Revenus mensuels | RevenueDot Pro | RevenueCat | Économie mensuelle |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999 (plafond)** | $2,500 | $1,501 |
| $1,000,000 | **$999 (plafond)** | $10,000 | $9,001 |

L’offre Enterprise est sur devis, à partir de $50,000 par an ([contacter l’équipe commerciale](https://revenuedot.app/contact-sales)). Le développement et les tests sont gratuits, sans carte bancaire ; vous ajoutez une carte au moment de passer en production.

La documentation complète et l’architecture sont dans le [README.md](README.md) en anglais et sur [revenuedot.app/docs](https://revenuedot.app/docs).
