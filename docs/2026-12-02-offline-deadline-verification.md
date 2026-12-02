# Offline verification of replacement deadlines

## December 2, 2026 update

The same 14 tests **fail on `ea8e6895fa8d88f4e21ea78dc51cdebbc79e66ee`** and
**pass on `a447820d9a484768650f65116fc4d59f0912b7a5`**, which includes PR #14.
The full fixed revision passed **244 tests across 19 files**, typecheck, and
build. Both revisions ran on Linux with Node.js 22.23.5 and container networking
disabled. [Test output](2026-12-02-offline-deadline-verification.txt)

The suite drives the real `submitWithConfirmation` loop and builders. Mocked
signing records the nonce, amounts, slippage, post-conditions, and target.
Each replacement preserves those arguments, follows the configured fee steps
and cap, and signs a deadline equal to the signing time plus the configured TTL.

| Case | Observation after PR #14 |
| --- | --- |
| Add, X-for-Y swap and 3- and 30-bin withdrawals, 120-second TTL | Each confirms on the fourth attempt. The 30-bin withdrawal confirms late in its replacement window. |
| Prepared Y-for-X swap, 540-second TTL | All four signatures preserve the direction, trade amounts, and post-conditions. The simulated block arrives while the original deadline is still valid, so the test checks the fresh stamps directly. |
| Prepared 1- and 36-bin withdrawals, 45- and 180-second TTLs | Both are first signed 7.25 seconds after preparation. With the chain 3 seconds behind, the 1-bin case confirms on the deadline. With the chain 23 seconds ahead, the 36-bin case confirms with 13 seconds left. The prepared amounts and post-conditions are preserved. |
| Original confirms during a rejected replacement or after an accepted one | The loop returns the original once in both races. The accepted-replacement case uses an add call with a 180-second TTL. |
| One or three failed status lookups | The replacement confirms once. One case also reports a superseded original, and another has the chain 25 seconds ahead. |
| Status unavailable through the full retry budget | Four candidates are signed and polled. The loop returns `timeout` with the fee still below the cap. |
| Fee-cap exhaustion and intermediate clipping | The loop stops at the configured cap with `timeout_max_fee`. The intermediate cap clips the second bump to 95,000 µSTX, with three total signatures. |

The earlier code still returns the expected terminal results in the three new
cases (reverse swap, accepted-replacement race, and sustained outage). Its
second signature carries the old deadline in all three, which is where those
tests fail. Some earlier cases instead fail outright in the simulated block.

PR #25 documents a longer TTL and a sustained outage. PR #30 explicitly covers
both swap directions. The cases here verify freshness even while a prepared
deadline remains valid and track the original through both accepted and rejected
replacement broadcasts. [PR #25](https://github.com/BitflowFinance/bitflow-market-maker-public/pull/25), [PR #30](https://github.com/BitflowFinance/bitflow-market-maker-public/pull/30)

The bigger withdrawals confirm when the simulated block uses the fresh window.
The client still stamps against wall time, so the usable window depends on
clock offset and inclusion time. This measures mocked client behavior and
encoded arguments. Deployed contract capacity, live inclusion, and real fees
are outside the measurement.

After `npm ci`, run the focused suite with the following command.

```sh
npm test -- test/replacementRouterDeadline.test.ts --reporter=verbose
```
