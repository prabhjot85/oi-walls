# Local Hedgewall MCP

Hedgewall exposes a local, read-only Model Context Protocol server over stdio. It reads the existing SQLite positioning database directly, so it does not start the Express API, poll the broker, refresh credentials, or write to the database.

## Start it from an MCP client

Configure the client to launch the project with the same Node installation used by Hedgewall:

```json
{
  "mcpServers": {
    "hedgewall-local": {
      "command": "npm",
      "args": ["run", "mcp"],
      "cwd": "/Users/prabhjot/code-base/trading-projects/hedgewall"
    }
  }
}
```

The process resolves `POSITIONING_DB_PATH` from `.env.local` or `.env`; otherwise it reads `data/positioning.sqlite` relative to the project directory. It opens SQLite with `readOnly: true`. Keep MCP client stdout reserved for protocol messages; startup diagnostics go to stderr.

## Tools

- `list_market_data`: list captured instrument/session/expiry combinations and capture counts.
- `get_market_context`: read the nearest capture at or before a requested time, with spot/futures, OI, OI change, seller-side OI-change heuristic, and initiated-delta context by strike.
- `screen_option_selling_candidates`: compare nearby OTM puts for a bullish view, OTM calls for a bearish view, or both sides. Candidates are sorted by distance from spot; no predictive score is claimed.
- `review_short_option_position`: compare a manually supplied short CE/PE position with stored spot, premium, nearby walls, and positioning metrics. P&L is indicative and only calculated when quantity is supplied.
- `backtest_golden_strike_selling`: replay the retained sessions with five-minute direction confirmation, OTM-only entries, and five-minute confirmed reversal/strike-shift exits. It reports per-unit option points before costs and exposes its assumptions in the result.

When a session contains more than one expiry, specify `expiry`. This avoids mixing separate option chains in replay calculations.

## Boundaries

The MCP server is an on-demand analysis interface. It cannot place, roll, or close orders, and it does not monitor a position in the background or send push alerts. For ongoing expiry-trade monitoring, use the dashboard's existing capture/notification path; a persistent manual-position tracker and explicit alert rules would need to be added separately. MCP outputs describe recorded data and heuristics, not validated trade recommendations. OI alone does not reveal who owns contracts.

Never put broker credentials, access tokens, TOTP secrets, or order-placement operations in MCP tools. Do not expose this stdio server through ngrok or a public network endpoint.
