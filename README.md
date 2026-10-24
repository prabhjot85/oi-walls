# HedgeWall positioning workspace

A React + TypeScript positioning workspace inspired by the supplied HedgeWall screenshots and walkthrough. The current screen includes the verdict, State / Flow / Initiated summary, OI × premium quadrant view, strike detail, and an illustrative replay slider.

## Run locally

1. Copy `.env.local.example` to `.env.local`.
2. Run `npm run dev` and open `http://localhost:5173`.
3. Click **Connect INDstocks** and either paste a current access token or choose **Set up TOTP for automatic tokens**. TOTP enrollment must first be completed on the INDstocks website. After that, enter the Client ID, MPIN, and Base32 secret once; the local API generates and verifies a token, then renews it before expiry.

The app starts with deterministic mock data when no INDstocks token is configured. The mock replay is illustrative and can be scrubbed or played through a simulated session.

## Data and calculation scope

The INDstocks access token is entered through the UI and sent only to the local Express server for validation and local storage in `.env.local`. For automatic TOTP generation, the Client ID, MPIN, and Base32 TOTP secret are sent only to that local server and stored there with file permissions `600`; they are never placed in browser storage or returned to the browser. `.env.local` is ignored by Git; do not add real credentials to source control. TOTP setup is web-only at INDstocks. The API's token-generation endpoint allows one request per 60 seconds, each generated token replaces the previous TOTP token, and the provider currently labels the endpoint provisional. Hedgewall generates one token per session and reuses it; it does not generate a token for each market-data request. Keep the machine clock synchronized, because repeated invalid TOTP submissions can lock token generation.

The INDstocks option-chain endpoint provides live option prices, OI and Greeks. A backend recorder captures a compact snapshot every 30 seconds during NSE market hours, even when the browser is closed, and stores it in `data/positioning.sqlite`. SQLite retains the most recent two recorded trading sessions. Set `POSITIONING_DB_PATH` to choose another database location.

The same SQLite database stores the Positioning paper journal and Iron Fly settings, active position, and closed-position history. Iron Fly browser state is imported once from its legacy localStorage key when no backend state exists; afterwards localStorage is limited to the browser-specific notification preference and transient caches.

Live **State** uses current OI. **Flow** and **Initiated** can compare each replay point either with that session's first capture between 09:15 and 09:20 IST or with INDstocks' previous-close OI and premium. The four OI × premium classes (long buildup, short buildup, short cover, long unwind) power the chart and strike detail. Premium-flat changes stay unclassified and are excluded from the Initiated direction and read coverage. This direction describes observed options positioning; it is not a leading signal or forecast. The replay can scrub or play either of the two retained sessions when snapshots exist. Older browser-local snapshots are imported into the database on first load. Clicking **Refresh** reloads the latest database snapshot; the backend recorder updates automatically every 30 seconds while the API server is running. If neither comparison baseline is available, only State is shown.

## Project commands

- `npm run dev` — Vite UI and local broker API server; API source changes restart the recorder automatically
- `npm run dev:ui` — UI only
- `npm run dev:api` — local INDstocks API server and snapshot recorder only, with automatic restart on source changes
- `npm run build` — TypeScript and production bundle
- `npm run lint` — ESLint
