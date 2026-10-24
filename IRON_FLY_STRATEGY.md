# Iron Fly strategy handover

This document is for the next person or AI assistant continuing the Iron Fly work in this repository. It separates the strategy rules inferred from the linked video from the product behavior the user requested and from implementation assumptions. It does not contain broker credentials.

## Product intent

Iron Fly is a separate strategy page inside the Hedgewall app. It is intended to help the user monitor this strategy alongside the existing positioning dashboard, using INDstocks market data. The user wants both:

- Paper positions, including optional automatic paper adjustments.
- Monitoring of a real position the user enters manually at the broker, using the actual fill prices entered into the app.

The user selected manual tracking of broker orders. **Do not add live order placement unless the user explicitly changes that instruction.** The page currently sends no orders. The default position size is two lots; the NIFTY lot size is read from the selected expiry's contract master rather than hard-coded.

## Source and provenance

The strategy reference is the user-provided YouTube video, [“Can Iron Fly Survive Extreme Volatility? | Payoff Can Mislead! | 2-Month Backtest”](https://www.youtube.com/watch?v=y_axYRG-sTY). Its transcript was exported from YouTube and reviewed. The transcript includes auto-caption uncertainty, so delta thresholds should remain configurable.

The video creator's walkthrough is educational material. Treat these as a configurable interpretation of that walkthrough, not as user instructions to place trades or as validated trading advice.

## Rules described in the walkthrough

1. **Initial position:** open a monthly NIFTY Iron Fly around the at-the-money strike: sell one call and one put at the same strike.
2. **Protective wings:** buy an out-of-the-money call and put near 0.20 absolute delta. The walkthrough generally leaves these hedges fixed after entry. It also observes that a closer hedge (around 0.30 delta) could be more appropriate in extreme volatility; that is discretionary, not a fixed rule.
3. **Short-leg adjustment:** when a short leg's absolute delta falls below about 0.20, buy it back and sell a same-side option near 0.40 absolute delta. Keep the protective wings fixed in the baseline interpretation.
4. **Repeat after reversal:** if price reverses through the level/strike to which a short leg was moved, the speaker discusses moving/repositioning that side again around 0.40 delta. The transcript does not specify a complete mechanical crossing rule. Keep the delta rule editable and surface the candidate so the user can review it.
5. **Exit:** the speaker describes usually exiting one day before expiry, but sometimes holding into expiry day when the range and margin allow. Profit-taking (for example, a chosen rupee target or time-of-day exit) is discretionary in the walkthrough, not a consistent entry/exit rule.

The video presents a limited two-month demonstration, reports one profitable month and one losing month, and recommends a much longer backtest. Those results are not independently validated and should not be presented as expected performance.

## Entry signal caveat

The video describes how to construct the initial position but does **not** define a precise market-timing trigger for entering it. Therefore, the app's “entry candidate” means only that it can currently construct the configured ATM short straddle and near-target-delta wings for the selected expiry. It is a prompt to review the legs and live prices, not a directional signal, guaranteed edge, or instruction to trade.

The app displays indicative credit and an estimated defined-risk loss from the current chain. These estimates exclude brokerage, exchange charges, taxes, slippage, partial fills, and liquidity effects. Current-chain LTP is not a guaranteed executable fill.

## Current application behavior

- The app has **Positioning** and **Iron Fly** pages. Iron Fly is implemented in `src/components/ironfly/IronFlyTab.tsx`; its scoped styles are in `src/components/ironfly/ironfly.css`.
- The Iron Fly page reads INDstocks option-chain Greeks and NIFTY contract metadata through the existing authenticated, read-only `/api/indstocks` proxy in `server/index.ts`.
- It defaults to two lots and shows only upcoming expiry dates that appear in both the NIFTY option-expiry list and NIFTY index-futures contracts. INDstocks documents index futures as monthly-only, so this intersection is used to filter out weekly option expiries. The first upcoming monthly expiry is selected by default.
- Initial wings target the configured delta (default 0.20). The option-chain polling interval is 30 seconds during NSE session hours while the document is visible. Static contract metadata is cached by expiry in the browser.
- When no position is active, a setup card lists the four legs, indicative net credit, and estimated maximum loss. It can open a paper position or start real-position tracking after the user enters the actual fill for each leg.
- Paper P&L marks legs to the latest observed LTP. Manual adjustment mode waits for the user to record a paper roll. Automatic adjustment mode records simulated rolls when a short-leg delta trigger fires; it never sends orders.
- Real-tracking mode records the user's supplied entry fills. It monitors the same live delta triggers and asks for the actual close and re-entry prices before recording a real roll. It does not execute or verify broker orders.
- A pending-action bell covers fresh in-session entry candidates, short-leg rolls, the configured expiry exit window, and optional profit thresholds. Desktop browser notifications are opt-in via **Enable desktop alerts** and require browser notification permission. Alerts are sent only while the app is open, market hours are active, and the last fetch is under 90 seconds old; this is not a server push service and does not wake a sleeping computer.
- The active position, settings, and closed-position history are stored in the backend SQLite database (`data/positioning.sqlite`), so they survive browser/device changes and server restarts.
- Browser `localStorage` is used only for the browser-specific desktop-alert preference and as a one-time migration source for older saved Iron Fly state.
- Closing a paper position or stopping real tracking moves the position and its roll history into the database's closed-position history.

## Data and execution limitations

- Historical INDstocks option candles do not include historical option-chain Greeks. Replaying the video's delta-trigger adjustment rules from candles alone would require estimated Greeks and assumptions about implied volatility. Do not describe such a replay as faithful without that model and clear caveats.
- The current backend `/api/indstocks` proxy accepts only GET requests. The provider documents order endpoints, but they have not been wired into this app. Its documentation also says static-IP whitelisting is required for placing, modifying, and cancelling orders. Any future live-order feature needs a separate, explicit product decision and robust partial-fill/error handling.
- The app currently follows the user-approved manual real-position workflow. Do not silently add an “automatic” live mode; the existing automatic switch is paper-only.

## Running and verification

From the repository root:

```sh
npm run dev:api
npm run dev:ui
```

The API server reads `INDSTOCKS_TOKEN` from `.env.local` (do not print or copy that secret into documentation). The UI uses the existing Vite proxy to `127.0.0.1:3001`.

The integrated UI bundle was checked with `npx vite build`, and the Iron Fly component was checked with a focused TypeScript invocation. The normal `npm run build` currently fails in existing test fixtures under `src/engine/classify.test.ts` (literal `initiatedSign` types) and `server/positioningRecorder.test.ts` (fixture `ce`/`pe` fields); these errors are outside the Iron Fly component.

## Suggested next steps

1. Inspect the integrated page in the running app with an authenticated INDstocks token and verify the chosen expiry, four legs, lot size, and actual delta signs against the provider response.
2. Test a paper entry and both manual and automatic paper roll flows using market replay/mock data before relying on live quotes.
3. Add backup/export for the shared local SQLite database if cross-device recovery is needed.
4. If backtesting is pursued, source historical Greeks or explicitly model them from option prices, spot, volatility, and time to expiry, then validate the model and assumptions.
