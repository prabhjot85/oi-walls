# HedgeWall positioning workspace

A React + TypeScript positioning workspace inspired by the supplied HedgeWall screenshots and walkthrough. The current screen includes the verdict, State / Flow / Initiated summary, OI × premium quadrant view, strike detail, and an illustrative replay slider.

## Run locally

1. Copy `.env.local.example` to `.env.local`.
2. Run `npm run dev` and open `http://localhost:5173`.
3. Click **Connect INDstocks**, paste a current access token, and save. The app validates it before storing it locally. Tokens expire after 24 hours; replace them from the same control when INDstocks rejects one.

The app starts with deterministic mock data when no INDstocks token is configured. The mock replay is illustrative and can be scrubbed or played through a simulated session.

## Data and calculation scope

The INDstocks access token is entered through the UI and sent only to the local Express server for validation and local storage in `.env.local`. It is never placed in browser storage or returned to the browser. `.env.local` is ignored by Git; do not add real credentials to source control.

The INDstocks option-chain endpoint provides live option prices, OI and Greeks. A backend recorder captures a compact snapshot once per minute during NSE market hours, even when the browser is closed, and stores it in `data/positioning.sqlite`. SQLite retains the most recent two recorded trading sessions. Set `POSITIONING_DB_PATH` to choose another database location.

Live **State** uses current OI. **Flow** and **Initiated** can compare each replay point either with that session's first capture between 09:15 and 09:20 IST or with INDstocks' previous-close OI and premium. The four OI × premium classes (long buildup, short buildup, short cover, long unwind) power the chart and strike detail. Premium-flat changes stay unclassified and are excluded from the Initiated direction and read coverage. This direction describes observed options positioning; it is not a leading signal or forecast. The replay can scrub or play either of the two retained sessions when snapshots exist. Older browser-local snapshots are imported into the database on first load. Clicking **Refresh** reloads the latest database snapshot; the backend recorder updates automatically every minute while the API server is running. If neither comparison baseline is available, only State is shown.

## Project commands

- `npm run dev` — Vite UI and local broker API server; API source changes restart the recorder automatically
- `npm run dev:ui` — UI only
- `npm run dev:api` — local INDstocks API server and snapshot recorder only, with automatic restart on source changes
- `npm run build` — TypeScript and production bundle
- `npm run lint` — ESLint
