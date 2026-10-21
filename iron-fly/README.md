# Iron Fly Paper Lab

Standalone paper-monitoring project for the Iron Fly rules discussed in the linked video. It is kept separate from the Hedgewall positioning dashboard and calls only the existing app's read-only INDstocks proxy at `/api/indstocks`.

## Run

Start the existing Hedgewall API server (port 3001), then from this folder run `npm run dev`. The project opens at `http://127.0.0.1:5175/`.

Dependencies are declared here and currently resolve from the parent workspace's `node_modules`; run `npm install` in this folder if you want it to stand alone.

## Implemented interpretation

- Start with a short call and put at the nearest strike to spot.
- Add fixed call and put wings selected near the configured absolute delta (default 0.20).
- When an active short leg's absolute delta falls below the configured trigger (default 0.20), show a same-side re-entry candidate near the target delta (default 0.40). The user records the roll; wings remain fixed.
- Start at two lots by default. Lot size is read from the selected expiry's INDstocks contract master, so the app does not assume a stale NIFTY lot size.
- Choose manual roll confirmation or automatic **paper-only** rolls. Auto mode never places live orders.
- Mark the simulated legs against current quotes and show configurable expiry/profit alerts.
- Persist the paper position and settings in this browser's local storage.

No broker order endpoints are called. Paper fills use observed LTPs and are not guaranteed execution prices. Historical replay/backtesting is omitted because the historical candle data documented for the current provider does not include historical option-chain Greeks; a delta-trigger backtest would otherwise invent inputs.
