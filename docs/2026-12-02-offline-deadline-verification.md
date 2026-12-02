# Offline verification of replacement deadlines

The same seven tests fail before the fix at `ea8e689` and pass at
`a447820d9a484768650f65116fc4d59f0912b7a5`, which includes PR #14. The
full Linux run passed 237 tests, typecheck, and build. Both revisions were
tested after dependency installation in a Node.js 22 container with networking
disabled. See the [test output](2026-12-02-offline-deadline-verification.txt).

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

The thirty-bin regression did not recur under the simulated timing. The
deadline still uses the signer's wall clock. This suite establishes behavior
with the modeled skew and delays. It does not characterize a chain clock
beyond that window or mainnet confirmation latency.

Run the focused suite after installing dependencies with `npm ci`:

```sh
npm test -- test/replacementRouterDeadline.test.ts --reporter=verbose
```
