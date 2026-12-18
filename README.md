# Unposted

Check whether a private USDC balance plus one fixed `0.1 BNB` lot covers a treasury reserve target without disclosing the target to the quote provider.

![Unposted showing a live sub-cent reserve shortfall with magnified endpoint detail](docs/evidence/01-gap.png)

## Three steps

1. **Check one lot** — Opens an ephemeral in-memory session (`Ed25519`), reads its confidential USDC balance after a real token refresh, simulates an independent empty intent on `intents.near`, verifies a signed `0.1 BNB -> USDC` public dry quote, and checks keyless `advanced` access.
2. **Move the target by one cent** — Press `ArrowDown` (or drag the notched marker / edit the target field) to cross from shortfall (`K + 0.01`) to coverage (`K`) while sending **0** additional HTTP requests.
3. **Inspect proof** — Expand the inline receipt to inspect the refreshed balance read, DIP-4 `intents_executed` simulation hash match, Ed25519 quote signature verification against the fixed SDK manager key, keyless `HTTP 401` partner access status, and the local-only `Required limit` formula.

## Verification

| Check | Command | Scope |
|---|---|---|
| Type check | `npm run typecheck` | Strict TypeScript (`ES2022`, `strict`, `noUncheckedIndexedAccess`) |
| Offline unit tests | `npm test` | `T01–T60` + regression checks (bigint math, surplus consistency, stalled-body timeout, nonce/DIP-4, session refresh/wipe, signature/echo parity, IME/slider/reset-axis/diagnostic-429 handlers, loupe CSS-pixel magnification, partner expiry timer, allowlist, CSP, privacy) |
| Production build & bundle guard | `npm run build` | Vite MPA (`/` + `/partner/`), `0` `node:*`/Buffer/process, `0` source maps |
| Node live provider smoke | `npm run smoke:live` | Node runtime `L02–L06` live against 1Click & FastNEAR for both BSC USDC and USDT pairs (`L08 SKIP` without partner key) |
| Local Chrome CDP E2E | `npm run test:e2e` | Local `dist/` static server (`127.0.0.1`) + Headless Chrome CDP only: live single-pair (`0.1 BNB -> USDC`) browser flow, `L07` 0-request edits/slider/reset-axis/sign-out, synthetic 429 cooldown (initial & diagnostic `basic`/`advanced` probes), `/partner/` local synthetic-session / empty-balance / public-dry UI test (not live Partner JWT), drag/IME/motion/receipt/mobile regressions across `1440×900`, `1366×768`, `390×844`, `360×800`. Post-deploy `L01` (deployed origin), WebKit, and live Partner JWT (`L08`) are **NOT RUN** locally. |

## Architecture

- **Static MPA**: `/` (`index.html`) for the main reserve check and isolated `/partner/` (`partner/index.html`) for one-shot owner Partner JWT dry checks, configured for Cloudflare Workers Static Assets (`wrangler.jsonc`, `not_found_handling: "none"`; live deployment and post-deploy `L01` remain unverified until a deployment receipt is recorded).
- **Per-path CSP**: `public/_headers` defines separate strict `Content-Security-Policy` headers for `/`, `/index.html`, `/partner/`, and `/partner/index.html` (`default-src 'none'`, `connect-src` restricted strictly to `https://1click.chaindefuser.com` and `https://free.rpc.fastnear.com`).
- **Zero persistence**: No cookies, `localStorage`, `sessionStorage`, `indexedDB`, analytics, or backend relay. Ephemeral keys are non-extractable Web Crypto `Ed25519` keys separated into simulation key A and session key B.

---

Scope: dry quote verification, ephemeral confidential balance read, and public empty-intent simulation only; no order is placed and no funds move.
Public-chain deposits and payouts remain visible on-chain, and confidential quotes require eligible partner access.
