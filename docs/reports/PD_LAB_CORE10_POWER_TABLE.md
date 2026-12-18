# PD-Lab CORE-10 §7.3 Power-Planning Table (offline planning artifact)

- Engine: `pd-lab-core10-study-statistics.v1`; seed 20261218; 10,000 simulations per scenario.
- Family α=0.05 over seven items → α* = 0.05/7 ≈ 0.007143 (SPEC §214). Direction split α*/2.
- n grid: 10, 20, 30, 50, 80, 120, 150, 200, 300, 500 independent groups.
- **Every scenario is an explicit planning assumption, not a measurement.** Sides are drawn independently per the engine's `INDEPENDENT_SIDES_EXPLICIT_ASSUMPTION` model; cross-arm correlation is NOT modeled. Single-item power is not joint power (§7.3: 同时模拟失访、A/A 噪声、护栏和预算 before any real run).
- Machine-readable companion: `PD_LAB_CORE10_POWER_TABLE.json` (same directory) with the exact scenario inputs for recomputation.

## X — X: 75% definite-win

Scenario input: definiteWinRate = 0.75 (wins incl. tie/missing losses). Power = Pr[Bin(n,p) ≥ k(n,α*)], exact binomial.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 5.6% | no |
| 20 | 17 | 22.5% | no |
| 30 | 23 | 51.4% | no |
| 50 | 35 | 83.7% | YES |
| 80 | 53 | 97.1% | YES |
| 120 | 76 | 99.8% | YES |
| 150 | 92 | 100.0% | YES |
| 200 | 120 | 100.0% | YES |
| 300 | 174 | 100.0% | YES |
| 500 | 281 | 100.0% | YES |

## X — X: 70% definite-win

Scenario input: definiteWinRate = 0.7 (wins incl. tie/missing losses). Power = Pr[Bin(n,p) ≥ k(n,α*)], exact binomial.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 2.8% | no |
| 20 | 17 | 10.7% | no |
| 30 | 23 | 28.1% | no |
| 50 | 35 | 56.9% | no |
| 80 | 53 | 80.5% | YES |
| 120 | 76 | 95.3% | YES |
| 150 | 92 | 99.1% | YES |
| 200 | 120 | 99.9% | YES |
| 300 | 174 | 100.0% | YES |
| 500 | 281 | 100.0% | YES |

## X — X: 65% definite-win

Scenario input: definiteWinRate = 0.65 (wins incl. tie/missing losses). Power = Pr[Bin(n,p) ≥ k(n,α*)], exact binomial.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 1.3% | no |
| 20 | 17 | 4.4% | no |
| 30 | 23 | 12.4% | no |
| 50 | 35 | 28.0% | no |
| 80 | 53 | 45.8% | no |
| 120 | 76 | 68.6% | no |
| 150 | 92 | 84.8% | YES |
| 200 | 120 | 93.9% | YES |
| 300 | 174 | 99.5% | YES |
| 500 | 281 | 100.0% | YES |

## X — X: 60% definite-win

Scenario input: definiteWinRate = 0.6 (wins incl. tie/missing losses). Power = Pr[Bin(n,p) ≥ k(n,α*)], exact binomial.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 0.6% | no |
| 20 | 17 | 1.6% | no |
| 30 | 23 | 4.4% | no |
| 50 | 35 | 9.6% | no |
| 80 | 53 | 15.2% | no |
| 120 | 76 | 25.8% | no |
| 150 | 92 | 40.3% | no |
| 200 | 120 | 53.1% | no |
| 300 | 174 | 77.9% | no |
| 500 | 281 | 96.2% | YES |

## YQ — Y/Q: candidate 35% / reference 15% / same 40% / unknown 10%

Scenario input: {"pCandidateWin":0.35,"pReferenceWin":0.15,"pSame":0.4,"pUnknown":0.1} (per-group four-cell + unknown distribution). Power via 10,000-run worst-case simulation of §7.2.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 0.0% | no |
| 20 | 17 | 0.8% | no |
| 30 | 23 | 0.8% | no |
| 50 | 35 | 2.4% | no |
| 80 | 53 | 4.5% | no |
| 120 | 76 | 8.3% | no |
| 150 | 92 | 11.2% | no |
| 200 | 120 | 17.4% | no |
| 300 | 174 | 30.5% | no |
| 500 | 281 | 56.3% | no |

## YQ — Y/Q: candidate 30% / reference 20% / same 40% / unknown 10%

Scenario input: {"pCandidateWin":0.3,"pReferenceWin":0.2,"pSame":0.4,"pUnknown":0.1} (per-group four-cell + unknown distribution). Power via 10,000-run worst-case simulation of §7.2.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 0.0% | no |
| 20 | 17 | 0.2% | no |
| 30 | 23 | 0.1% | no |
| 50 | 35 | 0.2% | no |
| 80 | 53 | 0.2% | no |
| 120 | 76 | 0.2% | no |
| 150 | 92 | 0.2% | no |
| 200 | 120 | 0.2% | no |
| 300 | 174 | 0.3% | no |
| 500 | 281 | 0.3% | no |

## YQ — Y/Q: candidate 25% / reference 25% / same 40% / unknown 10% (null)

Scenario input: {"pCandidateWin":0.25,"pReferenceWin":0.25,"pSame":0.4,"pUnknown":0.1} (per-group four-cell + unknown distribution). Power via 10,000-run worst-case simulation of §7.2.

| n | k(n, α*) | power | >=80% power? |
|---:|---:|---:|---|
| 10 | 10 | 0.0% | no |
| 20 | 17 | 0.0% | no |
| 30 | 23 | 0.0% | no |
| 50 | 35 | 0.0% | no |
| 80 | 53 | 0.0% | no |
| 120 | 76 | 0.0% | no |
| 150 | 92 | 0.0% | no |
| 200 | 120 | 0.0% | no |
| 300 | 174 | 0.0% | no |
| 500 | 281 | 0.0% | no |

