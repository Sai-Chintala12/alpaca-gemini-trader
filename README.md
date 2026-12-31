# alpaca-gemini-trader

Intraday US equities trader: Alpaca for data and execution, Gemini for trade review, deterministic risk checks in front of every order.

Long only. With paper keys it places paper bracket orders on its own.

## Run

Needs Node 24+.

    npm install
    cp .env.example .env      # fill in keys
    npm run build
    npm test
    npm start

## Behavior worth knowing

- The live endpoint also requires `ALLOW_LIVE_TRADING=true`.
- On startup and on Ctrl+C, unfilled entry orders from the local database are canceled. Filled brackets keep their stop and target.
- A partly filled entry is canceled and the filled shares are closed, since Alpaca has not activated the bracket legs yet.
- `taskkill /F` skips shutdown handling. The next start cleans up.

## Market data

- Only regular-hours bars are used. Calendar data handles holidays and early closes.
- 5m bars are built from 1m bars. History is backfilled at startup and after every reconnect.
- VWAP resets each session. ATR ignores the overnight gap. Relative volume compares the same time of day over up to 10 sessions.
- A symbol is paused if no bar arrives for `STALE_BAR_SEC` (default 150) during market hours.
- IEX is a small slice of US volume, so its VWAP, volume and spread differ from SIP.
- Alpaca allows one data stream per account on most plans. A second copy gets error 406.

## Agents

Run `npm run agents:check` after a build to make one real call per agent and print the latency.

- Runs on 5m closes, from the open until 15 minutes before the close.
- Momentum goes first. News and risk run only for a BUY, so most bars cost one call.
- A SELL on a held symbol closes it without further review. A SELL on anything else is ignored.
- The risk reviewer can confirm or veto. It cannot reverse the momentum call.
- Timeout, rate limit, bad JSON or a failed news lookup all give HOLD. A 429 pauses calls for 60s.
- One retry on a 5xx, inside the same `GEMINI_TIMEOUT_MS`.
- At most `GEMINI_CONCURRENCY` (3) requests run at once. The timeout starts when a request leaves the queue.
- Calls stop at `GEMINI_DAILY_CALLS` per day (counted per process). Check your limit in AI Studio.
- The news agent sees only headlines from the last 24h. There is no earnings calendar.

## Risk and execution

Keep the process running and the PC awake until the close. The 2% kill switch and end-of-day liquidation only work while it runs.

- Entries: 09:30 to 15 minutes before the close. Liquidation: 10 minutes before the close.
- Size: 1% of equity at risk to the stop, capped at a third of equity per position and by buying power. The cap usually binds, so real risk is below 1%.
- Stop is `STOP_ATR` x 5m ATR under the limit, target `TARGET_ATR` x ATR over it. Stops can slip or gap.
- Rejected if: spread 0.15% or more, quote older than 10s, price ran over 1 ATR past the signal, 3 positions open, `MAX_DAILY_TRADES` reached, confidence under `MIN_CONFIDENCE`, symbol already held, account blocked.
- Down 2% on the day: no more entries, bot positions are closed.
- An unfilled entry is canceled after `ENTRY_TTL_SEC`.
- A bot position with no working sell order for two checks is closed.
- Only positions the bot opened (tracked in the database) are touched. Deleting the database loses that record.
