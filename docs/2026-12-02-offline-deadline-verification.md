# Offline verification of replacement deadlines

## December 2, 2026 update

The expanded suite **fails 11 of 11 before PR #14** at
`ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee` and **passes 11 of 11 with the fix**
at `a447820d9a484768650f65116fc4d59f0912b7a5`. The full fixed revision passed
**241 tests across 19 files**, typecheck, and build. The same test file ran
against both revisions on Linux with Node.js 22.23.5 and container networking
disabled. See the [test output](2026-12-02-offline-deadline-verification.txt).

| Added case | Observation after PR #14 |
| --- | --- |
| One-bin withdrawal, 45-second TTL, chain 3 seconds behind | A call prepared 7.25 seconds before its first signature gets a fresh deadline on all four attempts. The fourth confirms exactly at the simulated deadline. |
| Thirty-six-bin withdrawal, 180-second TTL, chain 23 seconds ahead | The fourth attempt confirms with 13 seconds left. Per-bin amounts, one-sided minimums, aggregate minimums, and post-conditions match the original prepared call. |
| Three consecutive status lookup failures followed by a superseded original | The replacement returns one success after the original reports `dropped_replace_by_fee`. |
| 95,000 µSTX cap between planned fee steps | The second replacement uses exactly 95,000 µSTX and stays pending. The loop returns `timeout_max_fee` once, with three total signatures. |

On the earlier code, the simulated block rejects the two added withdrawal
cases and the replacement in the dropped-original case with a stale deadline.
The old fee-cap case reaches the expected cap and fails the deadline assertion.

## Original coverage

The suite drives the actual `submitWithConfirmation` loop and the actual add,
swap, and withdrawal builders. It intercepts signing, broadcast, and status
lookups, and advances a simulated chain clock. A status lookup returns
success only when the simulated block time falls within the signed deadline.

| Case | Observation after PR #14 |
| --- | --- |
| Add liquidity, swap, and three-bin withdrawal | Each call gets a fresh deadline on the first attempt and all three fee replacements. The fourth attempt confirms. |
| Thirty-bin withdrawal | The fourth attempt confirms even with the block arriving late in that replacement's window. The earlier deadline is not reused. |
| Original confirms during a rejected replacement | The loop returns the original transaction once. |
| Failed status lookup with the chain 25 seconds ahead | The next lookup resolves the transaction once. |
| Replacement fee cap | The loop uses the last allowed replacement, then reports `timeout_max_fee` without broadcasting again. |

Every call preserves the nonce, amounts, slippage arguments, post-conditions,
and target contract. The only expected changes are the configured fee steps
and a deadline equal to signing time plus the configured TTL.

The thirty- and thirty-six-bin cases confirm under the modeled timing. The
deadline remains based on the signer's wall clock, so the time available on
chain still depends on the clock offset and time to inclusion. Confirmation,
the deadline boundary, and the larger withdrawal are simulated. The tests
exercise the client and its encoded arguments; deployed contract capacity,
network inclusion, and real fees are outside the measurement.

Run the focused suite after installing dependencies with `npm ci`:

```sh
npm test -- test/replacementRouterDeadline.test.ts --reporter=verbose
```
