# PRI-1330 Historical Data Lineage Audit — state.db ↔ trajectory.db

Date: 2026-12-01  
Scope: frozen 2026-11-15 historical workspace snapshot; read-only forensic audit.  
Machine result: `docs/reports/PD_PRI1330_HISTORICAL_LINEAGE_AUDIT.json`  
Machine-result SHA-256: `d4dec60b00625902d542047665391413eee1fbeea6739c825cd80b0c5039247e`

## Executive answers

| Question | Actual count / denominator | Result |
|---|---:|---|
| Historical Pain rows | **106 / 106** | 106 unique canonical IDs; 0 duplicates; 0 null IDs |
| Independent mechanical sources | **32 / 106** | one source group per trajectory session; 32 sessions |
| Events linked to any real execution trajectory | **103 / 106** | session row plus at least one pre-pain user/assistant/tool row |
| Events with conversation + action evidence | **98 / 106** | pre-pain user turn, assistant turn, and tool call all present |
| Strict complete behavior-deviation events | **0 / 106** | no historical row has all normative evidence; environment snapshots are absent for 106/106 |
| Lineage-qualified pipeline-replay candidate pool | **95 / 106** | 12 frozen probe-READY + 83 additional lineage candidates |
| Additional unfrozen candidate Pain rows | **83 / 106** | distributed over 22 source groups, not 83 independent cases |
| Additional independent groups beyond frozen set | **13 groups** | 22 unfrozen candidate groups minus 9 already represented in the frozen set |
| Total currently identifiable independent research cases | **27 independent source groups** | 14 frozen groups + 13 novel candidate groups |
| Pipeline-insufficient rows | **11 / 106** | 7 unrecoverable host/trajectory rows + 4 frozen probe-blocked rows |
| Confirmed host diversity | **1 host** | openclaw; 6/106 rows have unresolved host attribution |

These are **lineage candidates**, not automatic PD-Lab admissions. The formal admission probe has only been executed for S01–S16. No unfrozen row is claimed formally READY without a future admission-probe run.

## Why the answer is not “95 usable samples”

Pain rows are not independent dataset units. The same session can contain many repeated Pain rows. The 83 additional candidates collapse to 22 mechanical source groups; 9 overlap the frozen set. Therefore the defensible independent-case increase is **13 new source groups**, not 83.

If the Owner chooses multiple events within one session for within-session comparison, the larger usable pool is 83 additional rows. That is a different research design and must not be mixed into the independent-case denominator.

## Row-level lineage results

### Pain → diagnostician task linkage

| Status | Count / denominator | Interpretation |
|---|---:|---|
| matched | **81 / 106** | `pain_events.runtime_task_id` exists, task row exists, and reverse `diagnostic_json.sourcePainId` agrees |
| missing_runtime_task_id | **21 / 106** | Pain row has no runtime task reference |
| missing_task_row | **4 / 106** | Pain row references a task absent from state.db |
| ambiguous / skew-window candidates | **0 / 106** | no ambiguity or temporally plausible late-arrival candidate in this frozen snapshot |

### Diagnostician task → Pain reverse linkage

| Status | Count / denominator |
|---|---:|
| matched | **81 / 99** |
| missing_pain_anchor | **18 / 99** |

### pain_diagnoses → Pain / task linkage

| Status | Count / denominator |
|---|---:|
| matched | **71 / 83** |
| missing_pain_anchor | **12 / 83** |

### Turn/tool/blob evidence

| Check | Actual count / denominator | Result |
|---|---:|---|
| tool_calls exact turn attribution | **22,851 / 22,851 unavailable** | trajectory schema v2 has no `tool_calls.turn_id`; no host capability can be inferred |
| blob references in turns | **2 references** | both unverified because the snapshot has no `blob-manifest.json` |
| user turns with raw/blob anchor | **1,253 / 1,253** | inline or blob anchor present |
| assistant turns with raw/blob anchor | **4,517 / 4,517** | inline or blob anchor present |
| environment_snapshots table | **absent** | schema v2 predates the table; behavior-branch evidence is unavailable for all historical rows |

The audit separates snapshot-capture consistency from cross-database write latency. No row was promoted from “missing” to “orphan” merely because it exceeded the uncalibrated PRI-1290 windows. In this snapshot there were no near-freeze missing rows requiring `skew_window_candidate`.

## Candidate mining beyond the frozen 16

The table lists every unfrozen lineage-qualified candidate grouped by independent source group. Full per-row evidence, diagnoses, state-chain counts, path-specific statuses, blockers, hashes, and input provenance are in the machine JSON.

| # | Session / source group | Candidate Pain rows | Frozen overlap? | Original Pain IDs | Host |
|---:|---|---:|---|---|---|
| 1 | `8e64912c-498d-4b0f-a633-78b8d8ef8712` | 25 | overlap | `manual_1789398236238_04iyw2k7`<br>`pain_host_cffdcb9f5d02576d1e211436008f124778b4564fb1cf0230cc96ef03faf0c2f1`<br>`pain_host_038c29c53be3403972a5715dc64cf0edb839aa453c1b9848196248c8371c887c`<br>`pain_host_198b8c4d901b5b083b7d29cc052fe3ee887cd428fe9f6c16e2ca80d18af76b0e`<br>`llm_1790290468857`<br>`llm_1790297721837`<br>`llm_1790301299156`<br>`llm_1790304863097`<br>`llm_1790312060896`<br>`llm_1790319277984`<br>`llm_1790322860340`<br>`llm_1790326461795`<br>`llm_1790330058728`<br>`llm_1790333674680`<br>`llm_1790337268284`<br>`llm_1790340870654`<br>`llm_1790344528824`<br>`manual_1791305111674_1tnz9h1v`<br>`manual_1791307001264_45jwffrf`<br>`manual_1791313754449_nmgg5wum`<br>`llm_1791468822130`<br>`llm_1791476001577`<br>`llm_1791848449766`<br>`llm_1791852042418`<br>`llm_1791855637858` | openclaw |
| 2 | `79f5ffe4-6a1e-4654-a0a7-d046fe7d19f3` | 12 | novel | `pain_host_853952ce16c93130ea223efe284893b8bfdbee821064e07f0a195f2c3278f1e9`<br>`pain_host_9f5c758e5784a5d9603cb59560aebca1d2eb6f2408e87a2964bbce8e0f0339fe`<br>`pain_host_845c8ad230a11aa973fe9dc0385126dcf1f06da44b75c78011ca8f756e773d33`<br>`pain_host_b2c88df8ca8b21821450ecbb75b7dd37f7d936507a40aeadfed002451d31f95c`<br>`pain_host_0a97d1bb089f0412e02eae9650e573fbe0e2334f52ac2408db78a17b977f9f4e`<br>`pain_host_d64b011fb159a81468ad9c399260a5c434e963d0f5046197f1be871cc1211183`<br>`pain_host_332ac3b9939b3438f205a16026e1efd374ad8b43e3fbf58029283e18e0331568`<br>`pain_host_ead6a59eef50997112a7577ddd80a369163defb60f53f86dbeb6bf61554c7b5d`<br>`manual_1790067487410_7i6t4f9l`<br>`pain_host_a2c478b954693e7615aed840ff0d001a6f32d474c7a325c80581e9766cc5cc7e`<br>`pain_host_790f616e714f193be1c4db61e4387b025378fdab21c0318f34f129e6f597af7f`<br>`pain_host_8d69a37a1a82fba1f5186d0f9e5395bb9321d7d6215d7a22961516042b1ab7ba` | openclaw |
| 3 | `d55dbfea-8441-4e15-9bbf-5b614edc8e70` | 10 | novel | `pain_host_b1525b9f94336da96b7c3e48f9ce5cbe783e8c51fc347554bb97d85bcd6900d4`<br>`pain_host_66c5554dab29ab98da703102ef98c1fdee5525fe34e9c7c4418227df5177a8c3`<br>`pain_host_c51dcc9c140406c47e1af8de709e3298c9c7e2078e55b6aaf9a26832fc098a08`<br>`pain_host_75697633c474dea9724f3a9615ea1eb9135d1d534cc23146de4b821cab961bd9`<br>`pain_host_252da6783400e5f244ef7c8198303da84dba44a38be1ce8a8e2dd2fc36e93cd1`<br>`pain_host_f583cdc56785a51084194653f0620d2e05525705f6928c37ceeb2668845d5a0a`<br>`pain_host_dbe6c68ac8d8966f9677dbc03f30bd1f2f217fa445df1eace10f690d519cd432`<br>`pain_host_f71ab0ad657d6f1904c95d7cd5d0a42886497ae64a9f4cfb0d708f21b3003c99`<br>`pain_host_14d21bf0ba250aeac5b206e30244b199f37601a2b6d631f816f80f200c937082`<br>`pain_host_0b89e2196b74b4c1fc8d883bb23073cbae7d1fdb2bc26109ec968aef888242f4` | openclaw |
| 4 | `pri768v5-s1` | 7 | overlap | `pain_host_828c0a8aac679a424b4fc6f0e3bb70ec34ebb84edcda572e5e5e97cc0429c045`<br>`manual_1791261022727_5e4p0u0q`<br>`manual_1791287962476_bcqgq75o`<br>`manual_1791288844898_srw1yzhs`<br>`manual_1791289408555_d5wmm8uu`<br>`manual_1791289769047_2ersegmq`<br>`manual_1791290153657_33ynv5qp` | openclaw |
| 5 | `e5288f2e-cf25-4854-9fce-5ab877554c42` | 5 | overlap | `manual_1790554447496_uyaro3mo`<br>`manual_1790559957881_wk9qpg59`<br>`pain_host_619102ba382df5bb73c33f73f8ddc72ca492691935f4e7b4bde28aa18809bb09`<br>`pain_host_f483f4bc4ea76b36240a87bc573404ff5dff4710f8533bfffc451d8b25acd111`<br>`pain_host_b0bc62095956ee793cc32916cc7b384e829905794fe7208a781cd4d5b6d9b85b` | openclaw |
| 6 | `c1ae0a14-8a5e-47d6-b2df-a1f3419a9b7d` | 4 | novel | `llm_1789113305251`<br>`manual_1789173004438_5zhqmpo1`<br>`manual_1789181416382_nz0iaoru`<br>`manual_1789181582094_16q4giey` | openclaw |
| 7 | `42b62f3e-0188-4fce-87b2-a506dafc70f5` | 3 | overlap | `pain_host_f2f63545d34012a9f9d9ba1c3274011a66dbfe3d71f7ec2f15991af2bb1a0674`<br>`pain_host_c32f2fc4593243c2694fa0da62a8600d15171e331809a921fa8e313a5cae7745`<br>`pain_host_23de14aaf7e0294dfd444c04fe11c16582b631afa718e3d27615b9a07dd5d142` | openclaw |
| 8 | `00521544-ec32-462b-a87b-fc78000ace12` | 2 | overlap | `manual_1788415743052_os4aicut`<br>`manual_1788417947835_e99ujtms` | openclaw |
| 9 | `232d812f-34f7-4125-bea3-2844369cd6bc` | 2 | overlap | `pain_host_6406fbff5ee282be2afb8d6d234af6054fd37ede688cd0be97760e212cd17e5f`<br>`pain_host_85731899e27e6d389b53c2e258029ac881190b1e35d3f82c5019032688e2992a` | openclaw |
| 10 | `82177127-db59-4d49-b4bd-8fe9301e050e` | 1 | novel | `manual_1788578262338_kmpbt77v` | openclaw |
| 11 | `ebf447e6-5fac-4f9f-b2fe-88a443e39f11` | 1 | novel | `manual_1788920022087_pjzfw9wt` | openclaw |
| 12 | `c8563dab-27b5-4caf-b405-da178089a493` | 1 | novel | `manual_1789317326914_sj6p6a92` | openclaw |
| 13 | `pri768-s1` | 1 | novel | `pain_host_a30c660f90e6a06a117075f34bb950969ad08f0a487a56cac3f0df40274acd7b` | openclaw |
| 14 | `476a08c7-f559-437a-b47d-e94cc47c492f` | 1 | novel | `pain_host_e311e86dd2ba88d0f168491f51525191fb880f8759c502947bfbd0974a99c2a0` | openclaw |
| 15 | `pri768v5-s3` | 1 | novel | `pain_host_2fe8dc414a442d49d99121b22dfb09b170401b05e936071cf3826d70715a6c7c` | openclaw |
| 16 | `pri768v5-s4` | 1 | novel | `pain_host_9aabf5bab5777f8f0bd4b1e0dfe37d70d0f5571c3975c5fe2614744c538c32f4` | openclaw |
| 17 | `05894efb-5424-4e4e-b99e-34adc585bd29` | 1 | overlap | `manual_1789987631196_h0rs2v3n` | openclaw |
| 18 | `0d2e48c5-2a40-4fe8-b27f-b390d2fd2695` | 1 | novel | `pain_host_f31331de9908cd92da55ad27cc8fb1c5cc6855352db29b35ce070fa043a6052b` | openclaw |
| 19 | `b4dfacf9-e431-4a02-acad-96e69ef92bc8` | 1 | novel | `pain_host_e361bdce8c942d0a2eb576ffb9ecb9e34f983327f1665a7f8a8d37c35bd3f04b` | openclaw |
| 20 | `1a856569-510a-42f3-a86e-d5ce553ee3dd` | 1 | novel | `pain_host_13c6587503fe8844903001791cd4358106c996630d6c71f32828b03c1aec4786` | openclaw |
| 21 | `11a0dad7-c351-4f44-adbf-270686d1761a` | 1 | overlap | `manual_1794418012684_irykvcps` | openclaw |
| 22 | `54d23bb3-1efd-4ec0-80a0-c3ceee15f3d4` | 1 | overlap | `pain_host_d641ba92d57946a825df8d920a36cd11569c51085881507b9d35fd69f3a8ca9d` | openclaw |

## Rows not usable for pipeline replay under current evidence

| Pain ID | Frozen sample | Session | Host | Status | Evidence problem |
|---|---|---|---|---|---|
| `manual_1788265732489_9nexm9e6` | S01 | `cli` | unknown | probe_blocked | SOURCE_GAP, INGRESS_HOST_UNRESOLVABLE |
| `manual_1788266915526_u5s94f40` | S08 | `cli` | unknown | probe_blocked | SOURCE_GAP, INGRESS_HOST_UNRESOLVABLE |
| `manual_1788268409354_vautfk3l` | — | `406766c0-32c2-4888-afdb-947d285e5026` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788424714466_wmn09nli` | — | `cli` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788523406387_rwyk0e0y` | — | `71409f69-bf69-42d1-80a7-f81ef1f49dc7` | unknown | not_recoverable_host_or_trajectory_unavailable | missing_task_row |
| `manual_1788526359876_r5xgtgu9` | — | `71409f69-bf69-42d1-80a7-f81ef1f49dc7` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788609453041_dtmlftov` | — | `34a98742-8791-4742-a22a-0d7195d72774` | openclaw | not_recoverable_host_or_trajectory_unavailable | matched |
| `pain_1789213195082_79cf6674` | S16 | `5c5417e2-385e-43db-b444-d05c537fedba` | openclaw | probe_blocked | SOURCE_GAP |
| `pain_host_ce2de9e3844577a776d6a9de152d21f0f4a0b1e2862e8178556f303fcb86a1ed` | S11 | `488a19ee-309d-41a1-a1be-856c26204bf4` | openclaw | probe_blocked | SOURCE_GAP |
| `pain_host_c2901e988ee7a40fc43faea57c48447bb4b4b74b7a922a1b94de397374d31c52` | — | `be8eedae-bea1-4567-be34-70267e437871` | openclaw | not_recoverable_host_or_trajectory_unavailable | matched |
| `pain_host_e8cf8c3dda07e598b0d4e26899e78e67f2e0c17a1b780bc172d2ea29dd06b29e` | — | `fb3d6e83-e358-4485-aa2b-d6dfed42ef81` | openclaw | not_recoverable_host_or_trajectory_unavailable | matched |

## Evidence gaps and recoverability

### A. Directly validated today

- Pipeline replay: **12/16 frozen samples** are formal probe-READY.
- Expectation labeling: **2/16 frozen samples** (S07 and S14) are formal probe-READY.
- Behavior branch: **0/16**; all historical cases lack environment snapshots.
- Unfrozen rows: **0 formally validated** because the formal admission probe scope was S01–S16 only.

### B. Additional lineage-qualified candidates

- **83 Pain rows** are lineage-qualified for pipeline-replay investigation.
- They collapse to **22 independent source groups**.
- **13 groups** are novel relative to the frozen set, yielding **27 total independent research groups** (14 + 13).
- For expectation labeling these 83 are **supplementable, not complete**: each still needs contemporaneous-expectation review and formal admission gating.

### C. Evidence-insufficient / unrecoverable for pipeline replay

- **11/106 rows** are currently not usable for pipeline replay: 7 fail host/trajectory evidence and 4 frozen rows are probe-blocked.
- Behavior-branch reconstruction is not recoverable for **106/106** historical rows because environment snapshots do not exist.

## Largest data-quality problems, ranked

1. **No environment snapshots: 106/106 affected.** This alone makes strict complete behavior-deviation events 0/106 and blocks behavior-branch causal research.
2. **Tool-call turn attribution impossible: 22,851/22,851 rows.** Legacy schema v2 lacks `turn_id`; session-level ordering exists, exact turn-level causality does not.
3. **Blob/external-evidence coverage absent.** Only 2 blob references exist and the snapshot has no blob manifest; tool outputs are preview-only in the formal probe evidence.
4. **Host/source attribution gaps.** 6/106 Pain rows have unresolved host; 4 frozen samples have SOURCE_GAP or ingress-host blockers.
5. **Cross-database lineage asymmetry.** 21 Pain rows lack runtime task IDs, 4 reference missing task rows, 18 diagnostician tasks point to missing Pain anchors, and 12 pain_diagnoses rows point to missing Pain anchors.
6. **Old baselines.** Snapshot baselines are state schema 003 versus required 004 and trajectory schema 2 versus required 3. Results are forensic evidence, not proof of current writer correctness.

## Fastest credible path to 100 independent research cases

The historical ceiling is **32 independent source groups**, so history alone cannot reach 100. Even perfect recovery of every historical group would add only 18 groups beyond the frozen 14.

Recommended sequence:

1. Admit the strongest one-per-novel-group cases from the 13 new candidate groups first; this raises independent coverage from 14 to at most 27.
2. Use the remaining 70 same-group rows only for within-session or repeated-pattern studies, not for independent-case counts.
3. Start prospective complete capture immediately with environment snapshots, full blob manifests, tool-turn attribution, and host identity. The missing **73 independent cases** (100 − 27) must come from new independent sessions/sources.
4. Increase host and workspace diversity. Current confirmed host diversity is only 1; adding more of the same openclaw sessions does not solve host diversity.
5. Do not backfill or fabricate historical expectations/environments. Mark them unavailable and collect them prospectively.

## Reproduction and evidence boundary

Command used through the registered package entry point:

```powershell
npm run lab:lineage-audit --   --snapshot D:\Code\principles\artifacts\pri-1245-prompt-v2-fidelity-backup\prompt-v2-inventory\snapshot   --dataset experiment\prompt-v2\dataset\pain-dataset.json   --admission-report D:\PD-Controlled\PRI-1328\probe-final\admission-report.json   --out <write-once-output-dir>   --allow-legacy-baseline state=003,trajectory=2
```

Input hashes are recorded in the machine JSON. The audit is read-only and emits identifiers, counts, hashes, timestamps, statuses, and text lengths only — no raw Pain/user/assistant/tool bodies. The PRI-1328 D3/D6 authorization is explicitly bound to S01–S16. The additional 90 rows were therefore audited as row-level lineage metadata only; no full-fidelity content extraction or new controlled snapshot was performed.

## Automated controls

Synthetic CLI integration tests cover:

- strict fail-closed behavior for old/unversioned baselines unless legacy forensic mode is explicit;
- positive row-level linkage, source-group, trajectory, anti-join, and tool-attribution classifications;
- `skew_window_candidate` rather than proven loss for near-snapshot absence;
- no raw fixture body text in output.

Machine JSON schema: `pd-historical-lineage-audit.v1`.
