# Hedgewall clone: dashboard guide

**Purpose:** build evidence about whether options-market context helps your intraday or positional paper-trading decisions. The dashboard does not identify actual buyers/sellers or forecast the index. An experimental setup prompt is included for paper review only; it is not a validated strategy and the app does not send orders.

## What is in the app

### Positioning

The main pane compares option-chain open interest and premium-based initiated flow across the selected range of strikes for the nearest NIFTY expiry.

- **State** is current open interest weighted by option delta and spot. It counts every contract as if bought; it does not tell us which side holds the contracts.
- **Flow** is the change in OI weighted by delta. It says where OI changed, without claiming who initiated it.
- **Initiated** infers a long/short interpretation from OI change and an estimate of which side initiated the trade. All initiated-delta views use the original OI-plus-premium method: OI increases/decreases are classified by whether option premium rose or fell. This estimates which side initiated the change; it does not reveal actual buyer/seller identity and can be affected by spot, time decay, and volatility.
- **Since open** requires the first saved capture between 09:15 and 09:20. State and total OI flow compare with that opening capture; initiated flow sums observed capture-to-capture estimates, so later readings cannot reclassify earlier intervals. Rolling-window readings sum those same classified intervals inside the selected window; previous-close compares the current chain with the saved prior-session close using the same OI-plus-premium classification. Gaps over two minutes are skipped. If the opening capture is missing, since-open initiated readings use the first saved capture and are labeled partial.
- **Previous close** uses the provider’s previous-close OI and premium when the saved chain contains them.
- **Chart, Delta by strike, and strike table** expose the same readings by OI class and strike. The charts’ scales can differ, so compare values within a measure, not bar lengths across separate measures.
- **Coverage and freshness** show whether the selected data is live, delayed, stale, replayed, or EOD, along with time, legs, strike count, and the share of OI change that could be classified.

The default live scope is 30 strikes above and below ATM (61 strikes total), one nearest expiry, sampled every 30 seconds while the API process is running during market hours. The Positioning tab has separate Indices and Stocks choices; stock options use their monthly expiry. The backend captures RELIANCE, SBIN, HDFCBANK, BSE, INFY, ADANIENT, ITC, and LAURUSLABS. Selecting a stock loads its saved chains into the same verdict, strike, replay, volatility, and confirmation panels. Each instrument remains stored separately.

The former Flow Surge tab has been replaced by **Setups**. Its cross-instrument detector runs after each successful live recorder capture, not when browsing replay. Signal direction follows the 15-minute delta change, which must agree with the 5-minute change and at least 60% of recent non-flat capture changes; at least 65% of accumulated absolute strike-level initiated delta must be one-sided. If this direction agrees with since-open net delta, it is labeled a flow trend; if it opposes since-open net delta, it is labeled a delta rollover. A ticker and signal type must qualify continuously for two minutes of live captures before the setup is recorded or notified; a direction/type change, failed reading, or capture gap over 90 seconds resets pending confirmation. The page reads stored current candidates and setup history. Historical rows show the first timestamp at which their saved captures would have satisfied the two-minute confirmation, labeled as estimated; backfill does not generate notifications. Repeated same-direction/type observations within two minutes update one episode's observation count and duration; a later recurrence becomes a new episode. Notifications are sent only when a confirmed new episode begins.

The confirmation chart and positioning timeline also have **Delta ROC reversal surges**, shown with a diamond. This early-watch heuristic needs a 20% move away from a meaningful accumulated-delta swing, a 2-minute rate in the reversal direction, 50% classification coverage, two consecutive qualifying captures, and 10 minutes between alerts. Initial swing points smaller than ₹5,000 Cr are ignored. The ROC floor is instrument-specific: NIFTY ₹900 Cr/min, BANKNIFTY ₹350 Cr/min, and SENSEX ₹650 Cr/min; other symbols currently use ₹900 Cr/min. The shared “Show overlays” controls toggle these and the confirmed flow-surge rings in both charts. These thresholds are provisional and have not been validated across enough sessions.

### Volatility and gamma context

For provider snapshots that include these fields, the panel shows near-ATM IV, a one-expiry IV smile by strike, the nearest-strike call-plus-put premium, a top-of-book bid/ask range for that straddle, the nearest OTM put-minus-call IV gap, and a strike profile of gross OI × gamma. It also shows a strike HHI, a concentration measure where a higher number means gamma weight is concentrated in fewer strikes.

IV minus session realized volatility compares annualized near-ATM IV with annualized realized volatility estimated from captured spot samples (currently about every 30 seconds) up to the replay playhead. It needs at least 30 observations. It is a rough same-session comparison, not a forecast or a claim that volatility is mispriced.

The gamma panel intentionally does not call the profile net dealer GEX, a gamma flip, or a directional signal. Open interest does not identify whether the holder is long or short. NSE EOD CSV imports do not provide IV or gamma, so those fields display as unavailable for those sessions.

### Open interest map

The OI overview shows put/call OI ratio inside the displayed strikes and selected expiry, call and put OI changes for the selected comparison, and the three largest OI strikes on each side. High OI can be useful context; it does not guarantee support or resistance. PCR is range-limited and should not be interpreted as a standalone signal.

### Replay and history

The replay control moves through saved snapshots captured every 30 seconds for an INDstocks session. The positioning, OI, volatility, and gamma panes use the selected frame. The database retains the five latest trading sessions per instrument, including both live captures and imported NSE EOD snapshots. The nine instrument chains are roughly 24 KB each in the current database; at the full capture rate, budget about 170–200 MB per trading day or approximately 0.9–1.0 GB for five sessions. Actual size depends on the broker’s returned strike count and how many captures succeed.

NSE reports are end-of-day snapshots, not intraday replay. The importer pairs daily OI change with open-to-close premium movement and estimates delta from moneyness. They are useful for checking parsing and calculations, but not for inferring what was knowable earlier that session.

### Price and positioning confirmation

For live-captured sessions, this panel plots NIFTY spot percent change from open and the since-open initiated-delta reading on one time axis. Hover points to see the sampled time, index level, percent change, and initiated delta. A summary compares their current directions, and counts how many of the last five captures kept the current positioning classification.

"Aligned" means the two directions agree and spot has moved more than 0.05% from the opening capture; “diverging” means they disagree; otherwise the panel says mixed/near-flat. The 0.05% band is a display convention, not a statistically validated threshold. All initiated-delta windows use the original premium-change classifier and existing ±₹100 Cr neutral band. Coverage under 50% is called out. These checks describe persistence/alignment; they do not establish predictive accuracy.

The experimental paper-trade decision aid has two stages. From 09:20, it can show a lower-confidence early call-side premium-selling candidate when since-open and 1-minute readings agree bearish, any available 5-minute reading is not opposing, all five latest captures remain aligned, and classified coverage is at least 50%. It mirrors this for a put-side candidate when readings agree bullish. The stronger confirmation tier additionally requires since-open, 5-minute, and 15-minute agreement. Otherwise it says to wait; price/positioning disagreement or both shorter windows pointing the other way triggers an exit review. This is an unvalidated heuristic: it does not know the trader's entry, strike, size, hedge, or premium stop, and it does not produce an automatic exit order. Keep paper-trade records and validate across many sessions before relying on it.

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
- Premium-based classification is an estimate, not true aggressor-side data; premium can move with the underlying, time decay, and IV.
- The near-ATM put/call IV gap uses nearest strikes, not delta-matched options. The bid/ask range is only a top-of-book snapshot, not a fill guarantee.
- The displayed ATM straddle uses last traded prices; it can differ from the quoted range.
- The gamma weight is `OI × gamma`, displayed gross by option side; it is not normalized dealer exposure.
- Current history is very short. Three NSE EOD sessions are only two session-to-session transitions; they cannot establish predictive value.
- Before judging an edge, collect timestamped live chain snapshots across many sessions and regimes, and define paper entry/exit rules including costs.

## Implemented now vs. deferred

Implemented: Delta/positioning, strike details, freshness/coverage, replay of captured sessions, IV and straddle context, gross gamma profile and concentration, OI map/PCR, backend-backed paper-trade journal, multi-instrument capture for three indices and six liquid stock options, and a separate recent-flow surge tab with instrument-linked notifications.

Deferred because the available history or assumptions do not support a trustworthy result yet: multi-expiry comparison/expiry grid; IV surface and delta-matched skew; dealer-side net GEX, gamma flip, call/put walls as dealer exposure; charms/vanna/hedge ladder; trade-level aggressor balance; statistical backtesting and cost-adjusted expectancy. The available option-chain docs expose live Greeks and IV but not historical Greeks for prior sessions. The premium-based initiated classifier still needs comparison across more sessions before it can be evaluated for predictive value.

## Running the app

The local API server reads `.env.local`, records live snapshots during market hours, and serves the journal database. Restart the API after changing server code or `.env.local`. The Vite UI hot reloads source edits when its dev server is already running. Do not paste API secrets into browser code or commit them.

## Nearby OI walls: buildup controls

In **Pin / Break → Spot vs. nearby OI walls**, the profile includes the nearest strike and up to three captured strikes on each side (seven levels when available). The left profile has three modes:

The **Chart price** selector switches the price trace between spot and the nearest listed futures contract. Futures prices are captured alongside option-chain snapshots while the API recorder is running. In futures mode, strike lanes are shifted by the futures-versus-spot basis at the selected replay time; option-chain walls and flow calculations still use the option data. Futures history is only available from captures made after this feature is enabled, so older sessions may show no futures trace.

- **Total OI** shows call and put OI separately at each nearby strike, in millions of underlying units (not lots or contracts).
- **OI change since open** shows current OI minus the opening capture. On a late-start session it says **since baseline**, with the exact baseline time in the readout. Dashed bars mean OI decreased. A missing baseline is unavailable, not zero.
- **Last 15 min** and **Last 30 min** show each option leg's OI change from the nearest capture at or before that rolling window's start. The baseline must be from the same session and expiry, and any capture gap over two minutes makes that reading unavailable.
- **Estimated writing** sums only adjacent captured intervals where OI increased and premium fell, weighted by absolute option delta and spot, in ₹ Cr. This is gross classified short-buildup activity; later exits are not subtracted. It is not the remaining short position or proof of seller identity.

Select a **Details** strike to follow a specific put, such as NIFTY 22,500, while hovering or replaying around a support test. The readout shows spot, timestamp including seconds, put OI change, and estimated put writing. Hover only inspects historical values; clicking the spot timeline moves replay and updates the wall profile. Wall line color and weight always reflect total OI at the selected replay capture, independently of the profile mode.

Calculations use only captures available at each timestamp. Baselines and writing totals reset across sessions or expiry changes. Missing legs and gaps over two minutes are not classified as writing. Premium also responds to spot, IV and time decay, so an increase in put OI alone is not evidence of put selling or a confirmed floor.

The instrument picker also includes **Gold, Silver, and Crude Oil · MCX**. Commodity charts use the nearest option expiry and its front-month futures quote as the displayed price. They expose raw OI, OI change, and rolling OI change only; the provider path does not supply the Greeks needed for the dashboard's delta-based metrics, so those calculations and controls are omitted. Commodity history starts when the API recorder is running during MCX hours and is not backfilled from earlier sessions. MCX hours vary seasonally; the current recorder window is a weekday approximation (09:00–23:30 IST), not an exchange holiday/session calendar.

### Cross-instrument one-way delta scan

The **Setups** page shows candidates across all captured indices and stocks without instrument selection. It aggregates initiated net delta across strikes and lists an instrument only when since-open and trailing 15-minute directions agree, at least 65% of the absolute strike-level delta is one-sided, and at least 60% of non-flat intervals in the last five minutes point the same way. Positive is labeled bullish; negative bearish. Historical episodes show first/last seen, observation count, and duration. Notifications are emitted once per new episode; a sustained candidate updates its existing history row instead of spamming another alert.

These thresholds are exploratory filters, not measured win probabilities. The aggregate option-chain delta is classified from OI and premium changes and can be affected by spot moves, IV, and data gaps. Treat the scan as a compact research watchlist, not a trade instruction.

### Live workflow: scalping and expiry option selling

Use a small set of views in sequence so multiple panels do not become competing signals:

1. **Check data first.** Confirm the instrument, expiry, capture timestamp, strike coverage, and whether the baseline is complete. A stale or partial chain is not a usable confirmation.
2. **For a scalp, start with Price × Delta.** Use price structure and the nearby call/put walls to identify a level being tested. Then check the OI Walls replay around that level for OI change and strike-level initiated delta. The wall check is context about the reaction at the level, not a signal to enter or hold by itself.
3. **Use positioning as a cross-check.** Compare spot with the since-open and short rolling initiated-delta readings. A conflict is a reason to wait or reduce confidence; a matching direction is not proof of a predictive edge. Use Setups as a watchlist for persistent one-way flow candidates, not as an automatic entry list.
4. **For expiry selling, open OI Walls and its Expiry selling context.** It shows the selected capture's ATM straddle, the nearest strong raw-OI call wall above spot, and put wall below spot. Treat spot ± straddle premium as a rough premium reference only: it is not a probability interval, expected-move guarantee, or safe short-strike boundary. Check the separate Volatility / gamma panel for IV and concentration context when available, and observe whether price accepts, rejects, or breaks the wall before considering a paper setup.
5. **Use Pin / Break as a secondary map.** Pin level and pressure can summarize concentration, but they do not establish that price will be attracted to a strike or that an OI wall will hold. Confirm with actual spot behavior and keep predefined risk limits.

The local **Price × Delta** tab provides a focused view with its own instrument, session, and 30-second replay controls; the same chart remains available within Positioning. Together with OI Walls replay, these cover the most useful live/replay workflow from Hedgewall's Scalper workspace. Hedgewall's strike build/unwind views are useful for locating concentrated activity; our estimated writing view is a related proxy, not an exact reproduction, because the broker snapshots do not identify trade aggressor or contract ownership. The expiry panel added here is deliberately descriptive. A useful next improvement is a replay-based wall-reaction journal (tests, rejections, breaks, and subsequent price movement) so the dashboard can be evaluated on outcomes before any setup is promoted to an alert or rule.
