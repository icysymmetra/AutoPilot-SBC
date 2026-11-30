# Solver fix test suite

Run from the extension root:

```powershell
node tests\solver-contract-run.mjs
```

This is the fast development loop. It uses frozen inputs, runs the real solver, and prints one short result per group. The original feasibility, cost, rarity, position and selection failures now pass. A failing test is not converted to a pass, skip or TODO.

Before considering a fix complete:

```powershell
node tests\solver-contract-run.mjs --full
```

The full run also exercises the large R2 catalogue, chemistry cost/order cases and the existing runtime gate. It normally takes tens of seconds on this host. Each group has a two-minute outer guard; these are not browser performance assertions.

## Focus on the area being changed

```powershell
node tests\solver-contract-run.mjs --list
node tests\solver-contract-run.mjs --group feasibility
node tests\solver-contract-run.mjs --group eligibility
node tests\solver-contract-run.mjs --group cost,properties
node tests\solver-contract-run.mjs --group selection,pipeline
node tests\solver-contract-run.mjs --group catalogue
```

The independent reference self-tests run before every selected group. If those fail, the runner stops with exit **2**. Fixture corruption, missing subjects, network attempts in contract groups, and a suite producing no verdicts are also infrastructure errors. Exit **0** means every executed contract passed, with no skipped or TODO tests. Exit **1** means there are test/coverage failures. Details and complete assertion messages are saved under `artifacts/solver-contract-runs/<run>/`.

## Coverage

| Group | What it checks | How it decides correctness |
|---|---|---|
| `reference` | The test oracle itself: rating, enumeration, native rarity flags, ownership, AND/OR, chemistry and locks | Hand-calculated examples; it imports no production solver/compiler/chemistry evaluator |
| `feasibility` | Completion and generation, 7/9/11-player squads, min/exact/max distinct and same-group bounds, locked/excluded owned items, real impossibility | Exhaustive small-pool enumeration plus independent validation |
| `eligibility` | Tradeability, first ownership, combined requirements, challenge OR, rare/common exclusivity, preferred and alternate positions, acquired-item validation | Explicit native semantics and a frozen original EA rarity-counter method |
| `cost` | 24 real-price mixed-constraint cases in both modes; reordered and renamed choices | Re-enumerates every one of 12,376 squads in each 17-card case |
| `properties` | Ten fixed seeds; generation/completion; reordering and adding an expensive legal alternative | Independently enumerates each transformed pool, so an extra option cannot erase a known answer |
| `selection` | Identity intersections, enough rating supply, complete chemistry structures | Known feasible witnesses and necessary bounds before invoking any solver |
| `prices` | Full frozen R2 identity alignment, both markets, malformed quotes, eligible availability, local cache reuse and publication age | Captured file hashes, original price decoder/client and fake time/transport |
| `pipeline` | Owned solve, priced fallback, empty-club generation, preservation toggle, disabled concepts/storage restrictions, first-provider failure and unknown prices | Actual page orchestration/selection/retry/readiness helpers calling the actual solver; discovery and transport are controlled |
| `catalogue` | Both markets and modes over the entire basic-card universe, real chemistry cost/order regression, enriched-position comparison | Known independently valid upper-cost bounds and independently checked positions/chemistry |
| `baseline` | Existing runtime tests, including cache failures, storage/restarts, protection and requirement parity | Runs the unchanged `.github/test-runtime.cjs` gate |

The fast suite currently has **131 tests**. The full suite adds eight catalogue cases and the existing baseline. Test counts are observations, not substitutes for the coverage requirements above.

`solver-contract-baseline.json` records the starting results: 20 failing fast tests and two additional chemistry failures in the full run. Those are repeated checks across five repair areas, not 22 independent bugs. The file is a progress reference, never a waiver or an allow-list. The runner does not consult it when deciding whether to pass.

Suggested first repair groups:

1. `eligibility`: native rarity exclusivity and preservation of the preferred position.
2. `feasibility` plus `properties`: exact distinct counts and resilience when legal choices are added.
3. `cost` then `catalogue`: joint completion cost and valid chemistry structures.
4. `selection` plus `pipeline`: R2 candidate reduction and actual fallback wiring.

## What a failure means

The assertion messages distinguish these cases:

- **Feasibility failure:** enumeration proves an answer exists, but the solver does not find it.
- **Cost failure:** the returned squad is legal, but a cheaper legal plan exists under the same stated objective.
- **Eligibility failure:** a purported legal or ready squad violates its actual requirements, or mutually exclusive categories both pass.
- **Selection failure:** a valid catalogue loses necessary supply or structure before the solver runs.
- **Infrastructure failure:** the fixture, reference model, production seam or runner is broken. Do not classify this as a solver finding.

The 240-card selection tests are acceptance gates for feeding a full R2 catalogue into the current selector. They do not claim that the shipped website-search ladder already suffers every naive whole-catalogue cap failure.

## Cost and ownership policy

Cost checks report raw purchase coins separately from purchase count. For mixed owned/concept cases, they allow the existing **150 coins per purchase** friction and compare with the independently enumerated optimum under that same friction. All-concept generation has a constant purchase count, so this is equivalent to minimizing coins. No test silently assigns a market sacrifice value to owned cards unless that test explicitly enables valuable-card protection.

An entirely owned valid squad remains the default preference. Mandatory/locked players remain mandatory. A market concept is acquired as tradeable and cannot manufacture first ownership. Unknown/extinct prices never become a zero-coin optimum; unpriced exploration may still produce a visibly unpriced, non-submittable plan.

## Fixture integrity and portability

`tests/fixtures/solver-contract/` contains a roughly 1.9 MB frozen capture and compact cases promoted from the audit. Tests do not read `artifacts/`, except to write new reports. They do not need the old local audit, live catalogue availability, an EA account, a browser or new downloads.

`provenance.json` records origin URLs, dates and SHA-256 hashes. The R2 snapshot is from November 2026. The archived native rarity method is from public EA build 11414 captured 6 November. Public catalogue metadata agreement is not proof of an actual player's native rareflag. Provider categories remain distinct from native eligibility.

`solver-contract-fixtures.cjs` was the one-time promotion helper. It refuses to overwrite existing fixtures. Do not refresh fixtures just to make failures disappear. New real captures should become explicitly versioned fixtures with independently justified expectations. Baseline source hashes are documentary; tests intentionally do not require production source to stay at the audited revision.

The page code is currently enclosed in a large script. The test loader executes the actual named functions in a VM, following the existing repository test seam. If those functions are refactored into importable modules, update the loader while preserving the behavioral assertions. Discovery and worker transport are fakes; solver verdicts and candidate selection are not faked.

## Fix workflow

1. Run the fast suite and open the failing group's log.
2. Choose a failure family, not one player ID. For example, repair exact distinct-count handling across nation, league and club constraints.
3. Make the smallest production change that addresses the family. Keep the independent oracle and frozen expectations unchanged unless the underlying native contract was wrong.
4. Run that group and `properties` to catch order/ID/candidate-expansion regressions.
5. Run the complete fast suite, then `--full`. Compare reports from the recorded source hashes.
6. Keep unresolved groups red. Do not add fixture-specific branches, weaken cost bounds, skip inconvenient seeds, or replace independent expectations with the solver's answer.

## Explicit remaining acceptance work

The production R2 integration now has decoder, cache, platform, generation-race, timeout and exact native-ID hydration tests. The isolated unpacked-extension check in `tests/r2-extension-browser.cjs` verifies real CDN reads over the page/content/service-worker bridge, warm reuse, PC isolation and durable worker restart. It uses an EA-origin fixture and no signed-in account.

Before claiming signed-in acceptance, add evidence for:

- The exact EA definition-ID route against the current signed-in client. Controlled tests cover missing details, late replies, native response envelopes and context changes; they do not establish live API acceptance.
- Native rareflag/base-player identity, special chemistry profiles and any cross-club chemistry relationships used by the integrated model. The independent chemistry oracle covers ordinary base-player rules only.
- Preserving and validating the returned concrete slot placement through apply, acquisition and reload. Current pure validation tests are not a signed-in apply test.
- Browser worker cancellation and end-to-end responsiveness under a large pool. Node timing and the outer process guard are not browser budgets.
- Separate non-mutating Generate/review checks for a partly owned club and an empty eligible club, followed by approved acquisition/submission testing.

Missing runtime evidence must stay visible. A passing offline suite must not be described as signed-in acceptance or guaranteed globally cheapest chemistry generation.
