[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oy-builds/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oy-builds/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Anchor & Dip-Pulse — BTC Race 4h

A cbBTC trading bot for the make.fun BTC Race 4h (1-minute bars, protocol
`agent-fun/bars-replay/v1`, spoken through the vendored SDK shim in
`vendor/makefun-bars.ts`).

The strategy holds one anchor position and pulses a small slice in and
out around it:

1. **Anchor** — on the first tradable bar, spend 100% of the cash on
   CBBTC.
2. **Pulse out** — after a full 16-bar cycle in the position, sell one
   $100 slice. The sale targets $100.50 of position value: a literal $100
   sale nets only about $99.90 after fees, slippage and pool impact,
   which is below the $100 minimum buy ticket, so the extra half dollar
   is a cost cover that keeps the rebuy fundable.
3. **Pulse back in** — rebuy the $100 slice as soon as the 3-bar return
   is at most −8 bps (a dip), or after waiting 5 bars, whichever comes
   first.
4. **Repeat** the 16-bar cycle for the whole window. If a sale ever nets
   less than the rebuy ticket, one more slice is sold rather than
   stranding the rebuy. Anything still held at the end is left for the
   replay's closing flatten, as the rules dictate.

All decisions are deterministic integer arithmetic on the bars the
harness sends — no clock, no network, no randomness — so two runs on
the same window produce byte-identical orders.

Local dev-window grade (practice, not a race result): net PnL +$12.98,
135 trades, max drawdown 3.53% — comfortably past the dev gate and the
20-trade / 25%-drawdown guardrails.

## Run

The grader runs it as `node main.ts` (Node 22, TypeScript type
stripping, standard library only). It reads newline-delimited JSON
(hello, batch, done) on stdin and answers each batch with one reply
line on stdout.

## License

MIT — see `LICENSE`.
