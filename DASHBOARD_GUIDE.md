# Hedgewall clone: dashboard guide

**Purpose:** build evidence about whether options-market context helps your intraday or positional paper-trading decisions. The dashboard is descriptive. It does not identify actual buyers/sellers, forecast the index, or recommend a trade.

## What is in the app

### Positioning

The main pane compares option-chain open interest and premium changes across the selected range of strikes for the nearest NIFTY expiry.

- **State** is current open interest weighted by option delta and spot. It counts every contract as if bought; it does not tell us which side holds the contracts.
- **Flow** is the change in OI weighted by delta. It says where OI changed, without claiming who initiated it.
- **Initiated** assigns a long/short interpretation from OI plus premium movement. That inference is imperfect: spot movement, time decay, and volatility can move option premium. Hedgewall’s current walkthrough describes an IV-aware interpretation, while the transcript used for this clone describes premium. The current app uses premium and should not yet be treated as a validated reproduction.
- **Since open** compares with the first saved capture between 09:15 and 09:20. If that capture is missing, initiated readings for that comparison are unavailable.
- **Previous close** uses the provider’s previous-close OI and premium when the saved chain contains them.
- **Chart, Delta by strike, and strike table** expose the same readings by OI class and strike. The charts’ scales can differ, so compare values within a measure, not bar lengths across separate measures.
- **Coverage and freshness** show whether the selected data is live, delayed, stale, replayed, or EOD, along with time, legs, strike count, and the share of OI change that could be classified.

The default live scope is 30 strikes above and below ATM (61 strikes total), one nearest expiry, sampled about once a minute while the API process is running during market hours.

### Volatility and gamma context

For provider snapshots that include these fields, the panel shows near-ATM IV, a one-expiry IV smile by strike, the nearest-strike call-plus-put premium, a top-of-book bid/ask range for that straddle, the nearest OTM put-minus-call IV gap, and a strike profile of gross OI × gamma. It also shows a strike HHI, a concentration measure where a higher number means gamma weight is concentrated in fewer strikes.

IV minus session realized volatility compares annualized near-ATM IV with annualized realized volatility estimated from one-minute spot samples up to the replay playhead. It needs at least 30 observations. It is a rough same-session comparison, not a forecast or a claim that volatility is mispriced.

The gamma panel intentionally does not call the profile net dealer GEX, a gamma flip, or a directional signal. Open interest does not identify whether the holder is long or short. NSE EOD CSV imports do not provide IV or gamma, so those fields display as unavailable for those sessions.

### Open interest map

The OI overview shows put/call OI ratio inside the displayed strikes and selected expiry, call and put OI changes for the selected comparison, and the three largest OI strikes on each side. High OI can be useful context; it does not guarantee support or resistance. PCR is range-limited and should not be interpreted as a standalone signal.

### Replay and history

The replay control moves through saved one-minute snapshots for an INDstocks session. The positioning, OI, volatility, and gamma panes use the selected frame. The database retains the two latest live sessions and up to 90 days of imported NSE EOD sessions.

NSE reports are end-of-day snapshots, not intraday replay. The importer pairs daily OI change with open-to-close premium movement and estimates delta from moneyness. It is useful to check parsing and calculations, but not to infer what was knowable earlier that session.

### Price and positioning confirmation

For live-captured sessions, this panel plots NIFTY spot percent change from open and the since-open initiated-delta reading on one time axis. Hover points to see the sampled time, index level, percent change, and initiated delta. A summary compares their current directions, and counts how many of the last five captures kept the current positioning classification.

“Aligned” means the two directions agree and spot has moved more than 0.05% from the opening capture; “diverging” means they disagree; otherwise the panel says mixed/near-flat. The 0.05% band is a display convention, not a statistically validated threshold. The current initiated label uses the existing ±₹100 Cr neutral band and premium-based classification. Coverage under 50% is called out. These checks describe persistence/alignment; they do not establish predictive accuracy.

The chart does not show VWAP because the current stored feed does not include underlying traded volume. It also does not establish trend structure or broad-market breadth; those need more suitable price-series and constituent data.

### Paper-trade journal

When the current live session has a fresh or delayed capture and a comparison baseline, you can record a paper short call or short put, thesis, strike, expiry, entry premium, quantity in units, and the reason/invalidation condition. The entry also saves spot, initiated delta, and classification coverage so you can compare outcomes with the context that was visible at the time. Record the exit premium after closing the paper idea.

The summary reports count, gross profitable share, and gross premium P&L. It does not yet model spreads, hedge legs, brokerage, taxes, slippage, margin, or capital usage. These entries are journal records only; the app sends no orders.

## Suggested research workflow

1. Before the session, write down one falsifiable idea (for example, whether a high-coverage bullish initiated reading plus stable IV context is followed by a smaller downside move). Define the horizon and what would invalidate it.
2. During the session, first check that data is fresh, the expiry and comparison window are clear, and classification coverage is adequate. Treat State and OI levels as context; use the time-stamped changes to see whether the picture is strengthening or fading.
3. Record the paper hypothesis before the outcome is known. Keep the structure, quantity, horizon, and exit rule consistent enough to compare samples.
4. Review after enough different sessions. Compare with a simple baseline and include realistic spreads, slippage, and fees outside the current gross journal metric. Track adverse movement as well as wins.
5. Segment results by volatility regime, trend/range day, expiry proximity, data coverage, and direction. Do not tune a rule to the handful of NSE EOD sessions currently available.

## Data and interpretation limits

- A minute snapshot is sampled data, not tick-by-tick order flow.
- OI changes do not reveal participant identity or long/short ownership.
- Premium-based buildup can be affected by underlying movement, time decay, and IV changes.
- The near-ATM put/call IV gap uses nearest strikes, not delta-matched options. The bid/ask range is only a top-of-book snapshot, not a fill guarantee.
- The displayed ATM straddle uses last traded prices; it can differ from the quoted range.
- The gamma weight is `OI × gamma`, displayed gross by option side; it is not normalized dealer exposure.
- Current history is very short. Three NSE EOD sessions are only two session-to-session transitions; they cannot establish predictive value.
- Before judging an edge, collect timestamped live chain snapshots across many sessions and regimes, and define paper entry/exit rules including costs.

## Implemented now vs. deferred

Implemented: Delta/positioning, strike details, freshness/coverage, replay of captured sessions, IV and straddle context, gross gamma profile and concentration, OI map/PCR, and a backend-backed paper-trade journal.

Deferred because the available history or assumptions do not support a trustworthy result yet: multi-expiry comparison/expiry grid; IV surface and delta-matched skew; dealer-side net GEX, gamma flip, call/put walls as dealer exposure; Hedgewall-style IV-based buildup variant; charms/vanna/hedge ladder; trade-level aggressor balance; statistical backtesting and cost-adjusted expectancy. The available option-chain docs expose some live Greeks and IV, but not historical Greeks for prior sessions. Several of these require multiple-expiry capture, more historical observations, or true trade-and-quote data.

## Running the app

The local API server reads `.env.local`, records live snapshots during market hours, and serves the journal database. Restart the API after changing server code or `.env.local`. The Vite UI hot reloads source edits when its dev server is already running. Do not paste API secrets into browser code or commit them.
