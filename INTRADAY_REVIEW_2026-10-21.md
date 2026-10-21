# Intraday positioning review — 21 Oct 2026

**Educational, retrospective paper-trading review.** This is not a trade recommendation. The examples describe situations one could have logged and tested; they do not establish that a trade was profitable or that the dashboard predicts price.

## Data covered

- The local archive contains **142 NIFTY option-chain snapshots**, from **09:49:44 to 14:54:35 IST**, with up to **61 strikes / 122 option legs** per capture.
- NIFTY was **23,055.40** in the first saved snapshot and **22,679.55** in the latest one, a change of **−375.85 points (−1.63%)** over that captured interval. Since the first capture was after the 09:15 open, this is not the full-session open-to-now move.
- The archive has material holes: the longest is about **123 minutes (11:17–13:20 IST)**, with other gaps of about **16 minutes**, **11 minutes**, and several shorter gaps. Any window that crosses a hole can miss meaningful intraday changes.
- The stored option set is a rolling, near-the-money chain. It does not provide a full-market view of every strike, and these snapshots do not record a separately auditable expiry field.
- The calculations below use the app's current classifier: OI change plus option-premium change labels buildup/unwind/cover, then delta-weights it into initiated direction. Premium also responds to spot, implied volatility, and time decay, so “bullish” or “bearish” is an inference—not proof of buyer/seller intent.

## What the readings showed

The broad session move in the captured period was sharply lower, but the short-window positioning verdict did not stay bearish. At **14:50 IST**, the app-style initiated-delta readings were bearish in all three windows:

| Comparison window | Initiated delta | Reading |
| --- | ---: | --- |
| 5 minutes | −₹2,831 Cr | Bearish |
| 15 minutes | −₹3,574 Cr | Bearish |
| 30 minutes | −₹8,309 Cr | Bearish |

NIFTY was **22,657.95** at that capture. By **14:52**, the 5-, 15-, and 30-minute readings were all positive (about **+₹2,242 Cr**, **+₹2,348 Cr**, and **+₹7,621 Cr**); at 14:53 the 15-minute reading turned negative again, then positive at 14:54. NIFTY had rebounded to **22,679.55** by 14:54.

This is a useful example of why the overall daily fall and the current intraday positioning read answer different questions. The session can be down substantially while a short rolling window detects a rebound—and that rolling read can flip quickly. It should not be treated as a stable signal by itself.

## Paper-trading scenarios worth logging

These are research examples, not entries to copy. No realized or hypothetical P&L is calculated because the project has not defined a complete entry, strike-selection, exit, and execution model.

### 1. Bearish confirmation episode: about 14:43–14:50

The 5-, 15-, and 30-minute readings were all negative from roughly **14:43 through 14:50**, while NIFTY moved from **22,676.40 to 22,657.95**. A paper-trading study could mark this as a possible **call-selling thesis** and record:

- the first time all chosen windows agreed;
- the selected call's delta, bid/ask spread, premium, and expiry;
- whether the signal remained aligned at each subsequent minute;
- a pre-defined invalidation rule and a risk cap.

The study must also record that the short-window readings reversed around **14:51–14:52** as price bounced. An exit rule based on signal invalidation would therefore matter at least as much as the entry. These snapshots alone do not tell us what a realistic fill or net return would have been.

### 2. Mixed evidence around 14:35–14:42

The 5- and 15-minute readings were positive around 14:35–14:41 while the 30-minute reading remained negative; by 14:43 the shorter windows had turned negative too. This is a useful **no-trade / wait-for-confirmation** example for a methodology that requires multi-window agreement. It illustrates how the longer window can retain earlier positioning while the shorter one reacts to a turn.

### 3. Bearish 5/15-minute episode around 13:40–13:50

The 5- and 15-minute readings were negative in this interval, and NIFTY drifted lower. The 30-minute comparison was unavailable for much of it because the baseline capture was stale. This can be logged as a lower-confidence case, but it should not qualify as three-window confirmation.

## What this review does and does not support

- It supports that the recorder stored useful minute-level snapshots during captured portions of the session and that rolling comparisons can distinguish recent flow from the broader session move.
- It does **not** show that the signal has a profitable edge. One day, a partial session, data gaps, and no pre-registered rules cannot establish that.
- It does not support an actual “best trade of the day” claim. That requires fixed rules tested over many sessions, realistic option fills, charges, slippage, expiry/strike selection, and risk sizing.
- The app's initiated classification is particularly sensitive to premium changes. Before using it as a filter, compare it against a separately implemented IV-aware method and test whether that changes the result.

## Suggested paper-test protocol

For each session, freeze the rules before looking at the outcome: chosen comparison windows; required agreement and persistence; option delta band and expiry; entry price assumption (for a seller, use the bid or a conservative fill); exit/stop/time rule; quantity; charges and slippage. Log every eligible signal, including skipped ones, and measure net return, worst adverse excursion, drawdown, win rate, and results by volatility and trend regime. Include days with missing snapshots and mark affected windows unavailable rather than silently treating them as complete.

The server is configured to keep polling through **15:40 IST**, but the database reviewed here currently ends at **14:54:35 IST**. This is therefore a partial-session review; it should be updated from the final archived snapshots after capture ends.
