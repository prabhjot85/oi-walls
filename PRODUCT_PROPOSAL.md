# Product proposal: intraday and positional options context

**Status:** First research-ready dashboard slice implemented; advanced analytics deferred pending defensible data/assumptions
**Product goal:** Help a paper trader assess whether the options market structure is consistent with a bullish, bearish, or range-bound hypothesis, and understand the volatility and expiry risks around short-call or short-put ideas. The workspace describes market data; it must not present a setup as a trade recommendation.

## Recommendation

Build a focused market-context workspace before attempting to clone every Hedgewall pane. Keep the current 30-strikes-per-side request (61 strikes around ATM) for the first release. Invest first in trustworthy data, transparent delta/OI readings, gamma levels, and volatility context. Add multi-expiry comparisons and replay next. Treat charm, vanna, and aggressor analysis as advanced work after the data pipeline supports them.

The user’s stated use case is finding broad directional context while paper trading premium selling. In that context, **gamma regime/levels and IV versus realized volatility are likely more useful early additions than a dense set of secondary panes**. They add context about likely hedging behavior and the price of volatility; neither establishes where the index will go.

## What I reviewed

- User-provided Delta walkthrough transcript and screenshots.
- Hedgewall’s official [Read the Terminal video series](https://hedgewall.in/read-the-terminal/videos/), which lists eight walkthroughs: Pin, Delta, Flows, Gamma, Gamma Density, OI, IV, and Expiry Grid.
- Hedgewall’s current [feature overview](https://hedgewall.in/pricing/), used to identify capabilities beyond the supplied Delta episode.
- The current Hedgewall clone implementation and local INDstocks API documentation.

The video series describes the analytics as calculated readings from the option chain, not forecasts or observed participant identities. The proposal keeps that distinction visible.

## Current product baseline

The clone already has a useful first version of the Delta/Positioning view:

- State, Flow, Initiated, a directional verdict, long/short split, and classification coverage.
- Table and four-quadrant views for long buildup, short buildup, short covering, and long unwinding.
- Strike-level calls and puts with OI change and State/Flow/Initiated delta values.
- Since-open and previous-close comparisons for live data, replay of recorded snapshots, and hover details for the top three strikes in each chart bubble.
- One-minute INDstocks option-chain snapshots and imported NSE end-of-day history.

Important limits to account for in the roadmap:

- The live request uses `strike_count=30`, which the API documentation defines as 30 strikes on **each** side of ATM (61 strikes total). This is the agreed starting scope, not the full chain.
- Live capture currently selects one expiry and stores OI, previous OI, premium, previous close, delta, and spot. It does not currently store IV, gamma, volume, bid/ask, or multiple expiries for analytics.
- NSE CSV history is end-of-day data. One-minute historical option candles provide OHLCV but not historical OI, so they cannot reconstruct minute-by-minute positioning.
- Current buildup classification compares OI change with premium movement. Hedgewall’s current Delta episode describes using OI and IV movement, with IV read relative to the chain. The supplied transcript describes premium instead. These methodologies can disagree; resolve and document this before calling the result a close match.
- The aggressor analysis shown in the supplied video is explicitly illustrative. The clone’s one-minute option-chain snapshots cannot reproduce trade-by-trade aggressor balance.

### Build progress · 20 October 2026

The first Delta-workspace build slice is now in the app:

- A freshness/coverage strip shows the latest capture time, strike and leg counts, and classified OI coverage. Today’s live session becomes the default replay session once captures exist.
- A new Delta-by-strike panel shows State, Flow, and Initiated bars with independent scales, call/put sides, OI-class markers, the nearest-to-spot row, and side totals plus net Initiated.
- The strike table now has a totals footer. Quadrant hover shows each circle’s share of classified delta as well as its top three contributing strikes.

The classification-method decision remains open: the app still uses premium movement, matching the supplied transcript; it does not yet calculate or display an IV-based alternative.

### Build progress · 20 October 2026 · volatility slice

- INDstocks chain capture now preserves IV, gamma, volume, and top bid/ask when returned by the API.
- The Positioning view now shows near-ATM IV, nearest-strike straddle premium, a near-ATM put/call IV gap, and a gross OI × gamma profile for strikes nearest spot.
- It also displays the one-expiry IV smile by strike plus a top-of-book call/put straddle bid/ask range and combined width when quotes are supplied.
- The OI overview adds range-limited PCR, call/put OI changes, and the three largest OI strikes per side.
- The gamma profile includes strike HHI concentration, without implying dealer-side exposure.
- IV versus session realized volatility is derived from saved one-minute spot captures up to the replay playhead; it stays unavailable until 30 intervals are present.
- A price/positioning confirmation panel plots spot percent change and since-open initiated delta on one shared timeline, reports simple direction alignment, and counts same-class readings across the last five captures. It discloses its 0.05% near-flat band and warns on low classification coverage.
- A SQLite-backed paper journal records thesis, short-call/short-put paper leg, entry premium, quantity in units, notes, entry spot, initiated delta, and classification coverage. It supports recording exit premium and summarizes gross outcomes. It is shown only for a fresh/delayed current live frame with a comparison baseline; no orders are sent.
- A reader guide in `DASHBOARD_GUIDE.md` explains the panes, formulas, paper-trading workflow, and data limits.
- The gamma view deliberately avoids net GEX, gamma flip, or dealer positioning claims: open interest alone does not identify which side holds each contract. The panel labels this limitation, and NSE EOD imports correctly leave IV/gamma unavailable.
- This is contextual information for later research and paper-trade evaluation; it is not yet a tested edge. Realized-volatility comparison and historical IV/Gamma comparison need more captured sessions.
- Multi-expiry comparison/expiry grid, IV surface, dealer net-GEX/flip, IV-based alternative classification, charm/vanna, trade-level aggressor flow, and cost-adjusted backtesting remain deferred because historical/provider data or a defensible assumption is missing. See the reader guide for the exact limits.
- The IV smile is one expiry only. Term structure and a full multi-expiry surface remain dependent on multi-expiry capture.

## Proposed roadmap

| Priority | Feature | Why it helps intraday trading | Why it helps positional trading | Data / effort |
|---|---|---|---|---|
| **P0** | **Data freshness and coverage strip**: selected index/expiry, spot, last successful capture, sample age, strike coverage, and comparison baseline | Quickly tells the trader whether a live read is current and whether it is since open or previous close | Makes daily comparisons reproducible and highlights gaps or stale sessions | Low. Uses the existing API and recorder; add explicit status/coverage fields. |
| **P0** | **Finish Delta by strike**: visual State/Flow/Initiated bars, independent scales, ATM/spot marker, class badges, totals row, and bubble share in hover | Shows where the current directional delta is concentrated and whether it sits near spot | Makes it easier to see which strikes and sides are changing over a session | Low–medium. Derived from the existing classified strike rows. Ensure displayed totals reconcile with the summary. |
| **P0** | **Validate and explain buildup methodology**: make premium-based and IV-aware interpretations explicit; show the inputs used for each class | Prevents a falling premium caused by spot movement or time decay from being presented as certain seller intent | Avoids comparing daily sessions using changing or hidden classification rules | Medium. Store IV on every snapshot, compare on a documented basis, and paper-validate both variants. |
| **P1** | **Gamma profile and levels**: net GEX by strike, gamma regime/flip, call/put walls, and the strongest nearby levels | Adds context for whether hedging pressure may dampen or amplify a move; levels can frame a paper-trade thesis | Helps identify levels and regime changes that may affect a position held for days | Medium–high. Requires gamma and a clearly disclosed sign/positioning assumption. Treat as descriptive, not predictive. |
| **P1** | **IV and premium context**: ATM IV, ATM straddle, skew/smile, term structure, and realized volatility comparison | Helps a premium seller assess whether premium is expanding or contracting and how much movement options price in | Helps compare volatility and premium across expiries and holding periods | Medium. INDstocks option-chain responses document IV; history is needed for realized-volatility comparisons. |
| **P1** | **OI view**: OI by strike, change since open and previous close, PCR and change-PCR, with an OI rotation/replay view | Shows where OI is building or being removed during the session, rather than relying only on a single snapshot | Helps track changes in positioning and compare sessions | Medium. Existing OI snapshots cover the basic series; multiple expiries and stronger replay are later additions. Treat PCR/max pain as context, not signals. |
| **P2** | **Gamma concentration (HHI)**: show whether exposure is concentrated in a few strikes or spread across the ladder | Helps judge whether a nearby level dominates or whether the profile is diffuse | Helps compare concentration across sessions and expiries | Low–medium once GEX is available. Use stable definitions and show the underlying strike shares. |
| **P2** | **Expiry grid**: selected measures across expiries, with 0DTE/weekly/monthly separated | Useful around expiry and when nearby expiries carry different pressure | High value for a position whose risk extends beyond the front expiry | High. Requires fetching and storing multiple expiries and normalizing their strike ladders. |
| **P2** | **Replay and session history**: all panes follow the same playhead; replay previous captured sessions | Lets a trader review how readings evolved before/after a paper entry | Supports post-session and multi-day review | Medium. Live minute OI snapshots build this forward; prior NSE EOD files are not intraday OI history. |
| **P3** | **Charm, vanna, hedge ladder, and gamma decay** | Advanced scenario context for how delta exposure changes with time, IV, and index movement | More useful for managing multi-day positions and expiry transitions | High. Requires complete Greeks/IV capture, careful units, and scenario validation. |
| **P3** | **Aggressor balance** | Could add trade-level context to the direction read if true prints and quotes are available | Lower priority for multi-day positioning | High and feed-dependent. Requires timestamped trades plus contemporaneous bid/ask data; one-minute snapshots are insufficient. |
| **Later** | **More indices, side-by-side comparison, saved/custom workspaces** | Helps a trader compare the index being traded with related indices and move quickly between layouts | Useful for cross-index context and repeatable multi-day review | High for multi-index data/model support; workspace persistence is mostly product/UI work. |

## Suggested release sequence

### 1. Make the current Delta view dependable

Add visible freshness and coverage, complete the strike visualization and reconciliation row, and clarify the selected comparison window. Decide whether the first release’s buildup labels are premium-based, IV-based, or both. Keep the 61-strike scope and measure how often relevant flow appears near the edge of that range. **Mostly implemented; classification method decision and validation remain open.**

### 2. Add the two views most relevant to the stated goal

Add gamma regime/nearby levels and IV/straddle context. Together, these provide a more complete read for paper-trading a directional or range-bound premium-selling hypothesis than OI classification alone. Keep the panes descriptive and show the assumptions behind each calculation. **IV/straddle and gross gamma-weight context implemented; net GEX/regime is intentionally deferred until a defensible positioning-side assumption is available.**

### 3. Build paper-trading evidence into the workflow

Let the user record a hypothesis, timestamp, intended structure, entry/exit, and outcome. Replay the data available at the decision time—not end-of-day values—and compare results after realistic spread, slippage, and fees. Report simple hit rate, average outcome, worst adverse move, and sample count. Do not tune the dashboard to a handful of sessions.

### 4. Expand history and advanced panes when the data supports them

Capture additional Greeks and IV at the same cadence, then add multi-expiry history and scenario panes. Build aggressor balance only if the broker feed provides the necessary time-and-sales and quote data; do not substitute one-minute price bars for that feed.

## Product acceptance criteria

- Every pane shows its data timestamp and the comparison window it uses.
- State, Flow, and Initiated definitions are available beside the readings; the selected-period totals and strike-level sums reconcile.
- A replay frame uses one consistent timestamp across every pane.
- End-of-day data is visibly labeled and never presented as intraday history.
- Missing/stale data is shown as unavailable rather than a neutral or zero signal.
- Paper-trading evaluation spans multiple market regimes and includes costs before the direction read is treated as useful.
- The interface labels analytics as positioning context, not a forecast, trade instruction, or identification of actual buyers/sellers.

## Sources

- [Hedgewall: Read the Terminal video series](https://hedgewall.in/read-the-terminal/videos/) — episode summaries and methodology for Pin, Delta, Flows, Gamma, Gamma Density, OI, IV, and Expiry Grid.
- [Hedgewall: feature overview](https://hedgewall.in/pricing/) — current product capability list.
- [INDstocks option-chain API documentation](https://api-docs.indstocks.com/utility/#option-chain) — option-chain fields and strike-count semantics.
- [INDstocks historical-data API documentation](https://api-docs.indstocks.com/historicalData/) — historical option candles and OHLCV field limits.
