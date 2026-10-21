# Paper-trading playbook for the Positioning dashboard

**Goal:** use the dashboard to form testable market hypotheses, record them before the outcome is known, and learn whether the information has helped. The dashboard is a research aid, not a forecast or trade recommendation. This guide is an educational workflow, not personal investment advice.

## The core idea

Do not ask one pane to tell you what trade to place. Ask whether several distinct observations are consistent with a written hypothesis:

1. **Positioning:** what OI-weighted delta is present, and how has it changed since the comparison baseline?
2. **Price response:** has NIFTY moved in the same direction, against it, or barely moved?
3. **Volatility and execution:** what IV and premium are being quoted, and are the bid/ask spreads narrow enough for a meaningful paper fill?
4. **Data quality:** are the captures fresh, is the baseline valid, and what share of OI change was classifiable?

State, PCR, largest-OI strikes, and delta by strike reuse much of the same option-chain OI. Treat them as different views of related data, not independent confirmations. Spot movement is a more independent check, though it can still be noisy.

## Before the session

- Start the API recorder before the open if you want the since-open baseline and full-session replay. The app records roughly one snapshot a minute while the API is running and the machine is awake and connected.
- Confirm the dashboard is on live INDstocks data, not mock or an NSE EOD archive. Check the capture time, expiry/strike coverage, and comparison baseline.
- Write one specific question for the session. Example: “When the since-open initiated read is positive with at least 70% coverage, does NIFTY’s next 30-minute return differ from sessions where price and positioning diverge?” This is a research question, not a setup.
- Define the observation horizon, inclusion rules, and what outcome you will measure before looking at the result. Avoid changing the rule after a loss or a win.

## During the session

### 1. Check the data first

Pause the analysis if the capture is stale, the selected day is an EOD archive, the comparison baseline is missing, or a large share of OI change is unclassified. A displayed number is not automatically a usable reading.

### 2. Read structure, change, then price

- **State:** current OI-weighted delta structure. It does not reveal who is long or short.
- **Flow:** OI change weighted by delta; it says where the chain changed, without assigning a side.
- **Initiated:** the app’s inferred direction from OI and premium changes. This is the least certain of the three because premium also responds to index moves, time decay, and IV. The implementation currently uses premium, not the alternative IV-aware method described in Hedgewall’s current walkthrough.
- **Price/positioning panel:** compare spot’s move from open with since-open initiated delta. “Aligned” is a simple sign comparison using a 0.05% near-flat band; it is not statistically validated. The last-five count shows short-term consistency, not predictive probability.
- **Volatility/OI panes:** use IV, straddle quotes, gamma weight, PCR, and large-OI strikes as context. Gamma weight is gross OI × gamma; OI does not show holder direction. PCR and OI concentrations are not guaranteed support/resistance.

Look for a sequence that persists, not a single attractive frame. A bullish initiated reading that strengthens while price is flat is different from one that strengthens while price rises; divergence deserves review rather than an automatic contrarian trade.

### 3. If you create a paper hypothesis, record it first

Use the journal only as a log of an idea, not as a signal generator. Record:

- directional thesis and why it is plausible;
- the exact paper leg, strike, expiry, entry premium, and quantity in units;
- the dashboard’s spot, initiated delta, and classification coverage (saved automatically);
- what would invalidate the idea, intended review/exit condition, and planned holding period in the notes.

The current journal supports a single short call or short put. It does not yet model a spread or multi-leg position. Its P&L is gross premium arithmetic and excludes bid/ask slippage, brokerage, taxes, hedges, margin, and capital usage. Do not compare that gross result directly with a live strategy result.

## Intraday and positional research are different

### Intraday

Use the one-minute captures to study how the read and index price evolve during the session. Define a fixed horizon (for example, 15 or 30 minutes) and record both return and maximum adverse movement over that horizon. Do not treat minute samples as tick-level order flow; OI and provider values can update irregularly.

### Positional

Use the dashboard as one part of a multi-day thesis. A single day’s OI or PCR is not enough to establish a positional bias. The current capture is one expiry and retains only a short live window; it does not yet provide a proper multi-expiry grid, historical IV surface, or robust multi-week positioning context. Keep expiry, overnight gap, event, and volatility risks in the paper thesis.

## Review after the session

1. Revisit each hypothesis at its predeclared horizon, not only at the close.
2. Record underlying return, option premium change, maximum adverse move, and whether the invalidation condition occurred.
3. Compare the hypothesis with a simple baseline (such as the unconditional average return over the same horizon) and with sessions where the dashboard read was neutral or conflicting.
4. Separate results by market regime, expiry proximity, volatility, time of day, coverage, and aligned/diverging status.
5. Keep all attempted observations, including missed entries and losing outcomes. Use enough sessions across different regimes before changing a rule.

For option-selling research, index direction alone is not enough to evaluate the trade: premium depends on direction, volatility, time, strike, and execution. A backtest needs option quotes available at the decision time and realistic fill/cost assumptions. The current history is too short for meaningful performance claims.

## Risk and evidence discipline

Options writing can incur substantial losses when the underlying moves against the position; the premium received does not remove that risk. NSE advises trading options only with relevant experience and high risk tolerance, and warns against using option writing to recover losses. [NSE: Be a Smart Investor](https://www.nseindia.com/static/invest/be-a-smart-investor)

SEBI reported that 93% of individual traders in equity F&O incurred losses over FY22–FY24 in its September 2024 study. That is market-wide historical context, not a prediction about any individual, but it underlines why a dashboard label should not be treated as evidence of an edge. [SEBI study release](https://www.sebi.gov.in/media-and-notifications/press-releases/sep-2024/updated-sebi-study-reveals-93-of-individual-traders-incurred-losses-in-equity-fando-between-fy22-and-fy24-aggregate-losses-exceed-1-8-lakh-crores-over-three-years_86906.html)

## Dashboard limitations to remember

- The live view covers 30 strikes above and below ATM for one nearest expiry.
- Captures are about once a minute; if the computer sleeps, the API stops, or the network drops, missed data is not backfilled.
- Since-open needs a capture in the opening window (09:15–09:20 IST). Starting late can leave that baseline unavailable for the day.
- NSE CSV imports are EOD only and use estimated delta. They do not support intraday replay or IV/gamma review.
- The current classification uses OI plus premium change; it does not identify actual buyers, sellers, or dealers.
- The chart’s 0.05% price band, five-capture persistence, and ₹100 Cr neutral band are app conventions, not validated thresholds.
- No cost-adjusted backtest or statistically established edge exists yet.

## Improvements needed before claiming an edge

Collect clean one-minute chain history over many sessions. Resolve whether premium-based or IV-based classification is being evaluated. Save the underlying price and option bid/ask available at each timestamp. Define a strategy, horizon, fill assumptions, costs, and risk rules before measuring outcomes. Then compare out-of-sample results against a baseline and report sample count, average result, dispersion, adverse movement, and costs. A handful of replay sessions is not enough to establish an edge.
