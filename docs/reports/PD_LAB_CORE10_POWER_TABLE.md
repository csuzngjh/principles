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

## Joint sensitivity for H1, H3 and H6 (A versus B)

Synthetic assumptions only. Algorithm joint-v1 uses a shared rank with probability 0.5 per endpoint. A/A disagreement and attrition make the affected group unknown. X wins and losses imply corresponding paired F changes. The N screen requires zero harm and the corrected upper bound. The illustrative cap counts 30 sends per group plus one possible retry. These are directional detection probabilities under the stated model. No confirmation size, cost or approval is inferred.

### conservative

{"name":"conservative","win":0.3,"loss":0.17,"tie":0.38,"missing":0.15,"xWin":0.61,"xLoss":0.25,"dropout":0.08,"aaNoise":0.05,"harm":0.003,"retry":0.2,"cap":15060}

| n | Forward | Reverse | N pass | Budget pass | Mean calls |
|---:|---:|---:|---:|---:|---:|
| 10 | 0 | 0 | 0 | 1 | 301.9939 |
| 20 | 0 | 0 | 0 | 1 | 603.9851 |
| 30 | 0 | 0 | 0 | 1 | 906.028 |
| 50 | 0 | 0 | 0 | 1 | 1509.9412 |
| 80 | 0 | 0 | 0 | 1 | 2415.9973 |
| 120 | 0 | 0 | 0 | 1 | 3623.9867 |
| 150 | 0 | 0 | 0.6362 | 1 | 4530.0475 |
| 200 | 0 | 0 | 0.5444 | 1 | 6039.8847 |
| 300 | 0 | 0 | 0.4113 | 1 | 9060.0647 |
| 500 | 0 | 0 | 0.2231 | 0 | 15100.0387 |

### central

{"name":"central","win":0.4,"loss":0.14,"tie":0.38,"missing":0.08,"xWin":0.7,"xLoss":0.2,"dropout":0.04,"aaNoise":0.03,"harm":0.001,"retry":0.12,"cap":15060}

| n | Forward | Reverse | N pass | Budget pass | Mean calls |
|---:|---:|---:|---:|---:|---:|
| 10 | 0 | 0 | 0 | 1 | 301.2004 |
| 20 | 0 | 0 | 0 | 1 | 602.3693 |
| 30 | 0 | 0 | 0 | 1 | 903.5956 |
| 50 | 0 | 0 | 0 | 1 | 1505.9591 |
| 80 | 0 | 0 | 0 | 1 | 2409.6527 |
| 120 | 0 | 0 | 0 | 1 | 3614.341 |
| 150 | 0.0185 | 0 | 0.8589 | 1 | 4518.0287 |
| 200 | 0.0366 | 0 | 0.8158 | 1 | 6023.9283 |
| 300 | 0.0803 | 0 | 0.7352 | 1 | 9036.0007 |
| 500 | 0.1013 | 0 | 0.6092 | 0.5319 | 15060.0277 |

### optimistic

{"name":"optimistic","win":0.48,"loss":0.1,"tie":0.38,"missing":0.04,"xWin":0.78,"xLoss":0.14,"dropout":0.02,"aaNoise":0.01,"harm":0,"retry":0.05,"cap":15060}

| n | Forward | Reverse | N pass | Budget pass | Mean calls |
|---:|---:|---:|---:|---:|---:|
| 10 | 0 | 0 | 0 | 1 | 300.4956 |
| 20 | 0 | 0 | 0 | 1 | 600.9949 |
| 30 | 0 | 0 | 0 | 1 | 901.5148 |
| 50 | 0 | 0 | 0 | 1 | 1502.4834 |
| 80 | 0 | 0 | 0 | 1 | 2404.0231 |
| 120 | 0 | 0 | 0 | 1 | 3605.9675 |
| 121 | 0 | 0 | 0 | 1 | 3636.0326 |
| 122 | 0 | 0 | 0 | 1 | 3666.1589 |
| 123 | 0 | 0 | 0 | 1 | 3696.1397 |
| 124 | 0 | 0 | 0 | 1 | 3726.224 |
| 125 | 0 | 0 | 0 | 1 | 3756.2907 |
| 126 | 0 | 0 | 0 | 1 | 3786.3646 |
| 127 | 0 | 0 | 0 | 1 | 3816.3802 |
| 128 | 0 | 0 | 0 | 1 | 3846.4591 |
| 129 | 0 | 0 | 0 | 1 | 3876.436 |
| 130 | 0 | 0 | 0 | 1 | 3906.5243 |
| 131 | 0 | 0 | 0 | 1 | 3936.5523 |
| 132 | 0 | 0 | 0 | 1 | 3966.6478 |
| 133 | 0 | 0 | 0 | 1 | 3996.6806 |
| 134 | 0 | 0 | 0 | 1 | 4026.7013 |
| 135 | 0 | 0 | 0 | 1 | 4056.7199 |
| 136 | 0 | 0 | 0 | 1 | 4086.7945 |
| 137 | 0 | 0 | 0 | 1 | 4116.8481 |
| 138 | 0 | 0 | 0 | 1 | 4146.905 |
| 139 | 0 | 0 | 0 | 1 | 4176.9768 |
| 140 | 0 | 0 | 0 | 1 | 4206.9944 |
| 141 | 0 | 0 | 0 | 1 | 4237.0395 |
| 142 | 0 | 0 | 0 | 1 | 4267.0597 |
| 143 | 0 | 0 | 0 | 1 | 4297.1447 |
| 144 | 0.9472 | 0 | 1 | 1 | 4327.2427 |
| 145 | 0.9509 | 0 | 1 | 1 | 4357.2283 |
| 146 | 0.9502 | 0 | 1 | 1 | 4387.3105 |
| 147 | 0.9543 | 0 | 1 | 1 | 4417.3458 |
| 148 | 0.9528 | 0 | 1 | 1 | 4447.4466 |
| 149 | 0.9544 | 0 | 1 | 1 | 4477.5243 |
| 150 | 0.9579 | 0 | 1 | 1 | 4507.5238 |
| 200 | 0.9945 | 0 | 1 | 1 | 6010.0101 |
| 300 | 1 | 0 | 1 | 1 | 9015.0332 |
| 500 | 1 | 0 | 1 | 1 | 15024.9765 |

