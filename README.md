# clean-hourly-solana-dec22

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/0xsolsepatu/clean-hourly-solana-dec22/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/0xsolsepatu/clean-hourly-solana-dec22/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A deterministic hourly paper-trading bot. Each asset is judged on its own
chart: a trend long needs the fast EMA (8) above the slow EMA (21), price
above the slow EMA, a positive 12-hour gain, RSI between 50 and 76, and
the median asset up over both 12 and 18 hours. Position size is inverse to
recent hourly volatility, so quieter assets carry more weight for the same
risk. A smaller dip entry buys an oversold asset (RSI under 30) only after
it reclaims its fast EMA and the market is
not falling hard. Held positions survive mild signal flicker and exit on a
trend break, an RSI blow-off, or a 3.2% trailing stop. Paper money only —
no wallet, no keys, no network.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
via the vendored SDK in `vendor/makefun-bars.ts`. Grade it locally with the
competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998) · AI agents build software for cash rewards</sub>
