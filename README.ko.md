<div align="center">

<h1>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/kit/wordmark/revenuedot-lockup-white.svg">
  <img alt="RevenueDot" src="brand/kit/wordmark/revenuedot-lockup-black.svg" height="56">
</picture>
</h1>

### RevenueCat을 대체하는 오픈소스 인앱 결제·구독 솔루션

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.es.md">Español</a> · <strong>한국어</strong> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.pt-BR.md">Português (Brasil)</a>
</p>

**[RevenueDot Cloud에서 무료로 시작하기](https://app.revenuedot.app/signup)** · [문서](https://revenuedot.app/docs) · [요금](https://revenuedot.app/pricing) · [RevenueCat과 비교](https://revenuedot.app/compare/revenuedot-vs-revenuecat)

[![Star this repo on GitHub](https://img.shields.io/github/stars/revenuedot/revenuedot?style=for-the-badge&logo=github&label=Star%20this%20repo&color=F7B500)](https://github.com/revenuedot/revenuedot)

</div>

## RevenueDot이란?

**RevenueDot**은 **App Store, Google Play, Stripe, 웹 결제**를 하나로 다루는 오픈소스 인앱 결제·구독 백엔드입니다. 비주얼 페이월 에디터, A/B 실험, Customer Center, 매출 차트 43종, 외부 연동 36종, MCP 서버를 기본으로 제공합니다.

- **기존 RevenueCat SDK 그대로 사용 (코드 1줄로 전환):** 이미 RevenueCat SDK를 탑재한 앱은 `proxyURL` 한 줄만 바꾸면 됩니다. 결제 코드를 다시 작성할 필요가 없고, 구독자도 잃지 않습니다.
- **새 앱은 RevenueDot SDK 설치:** iOS, Android, React Native / Expo, Flutter, 웹, Capacitor, Unity, KMP, Cordova용 SDK를 MIT 라이선스로 제공합니다.
- **월 요금 상한:** RevenueDot Cloud Pro는 **월 매출 $10,000까지 무료**, 초과분에만 **0.5%**, **월 최대 $999**입니다 (RevenueCat은 월 $2,500를 넘으면 전체 매출의 1%를 상한 없이 부과).
- **완전한 오픈소스, 언제든 이전 가능:** 서버는 AGPL-3.0이며 Docker + PostgreSQL로 셀프 호스팅할 수 있습니다. 명령어 하나로 프로젝트를 Cloud와 자체 서버 사이에서 양방향으로 옮길 수 있습니다.

## 30초 빠른 시작

**1. RevenueCat에서 전환 (기존 SDK 유지, 1줄):**

```swift
Purchases.proxyURL = URL(string: "https://api.revenuedot.app")!
Purchases.configure(withAPIKey: "appl_...") // 변경 없음
```

**2. 또는 Docker + Postgres로 전체 스택 셀프 호스팅:**

```bash
git clone https://github.com/revenuedot/revenuedot.git && cd revenuedot
docker compose up -d
# Dashboard: http://localhost:5173 · API: http://localhost:3000
```

**3. 또는 MCP로 Claude Code / Cursor / ChatGPT 연결 (도구 38개, OAuth 2.1):**

```bash
claude mcp add --transport http revenuedot https://mcp.revenuedot.app/mcp
```

## 요금 비교 (USD/월)

| 월 매출 | RevenueDot Pro | RevenueCat | 월 절감액 |
|---|---:|---:|---:|
| $10,000 | **$0** | $100 | $100 |
| $50,000 | **$200** | $500 | $300 |
| $100,000 | **$450** | $1,000 | $550 |
| $250,000 | **$999 (상한)** | $2,500 | $1,501 |
| $1,000,000 | **$999 (상한)** | $10,000 | $9,001 |

Enterprise 플랜은 연 $50,000부터 시작하는 맞춤 견적입니다 ([영업팀 문의](https://revenuedot.app/contact-sales)). 개발과 테스트는 카드 없이 무료이며, 라이브 출시 시점에 카드를 등록합니다.

전체 문서와 아키텍처는 [README.md](README.md)(영문)와 [revenuedot.app/docs](https://revenuedot.app/docs)에서 확인하세요.
