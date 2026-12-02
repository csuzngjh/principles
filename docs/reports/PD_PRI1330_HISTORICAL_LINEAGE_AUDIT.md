# PRI-1330 Historical Data Lineage Audit — Remediated v1.2

Generated: 2026-12-02T00:24:32.005Z
Machine JSON: `docs/reports/PD_PRI1330_HISTORICAL_LINEAGE_AUDIT.json`
JSON SHA-256: `7389dc6cd15d890caa3fa9c5ada492b6f9a9c43dde7690909b1bef88c989107d`
Snapshot mode: **LEGACY_FORENSIC / DEGRADED** (NOT_FORMAL)

## Executive answers

| Question | Count / denominator | Result |
|---|---:|---|
| Historical Pain rows | **106 / 106** | 106 unique canonical IDs; 0 duplicates |
| Raw mechanical source groups | **32** | one group per distinct raw session id |
| Verified independent source groups | **31 / 32** | sentinel `cli` group is INVALID_SESSION, not independent evidence |
| Invalid sentinel groups | **1** | 3 Pain rows use sentinel `cli`/`unknown` |
| Events with real execution trajectory | **103 / 106** | strict pre-pain trajectory evidence |
| Events with conversation + action rows | **98 / 106** | row-level presence only; exact tool-turn attribution unavailable |
| Strict complete behavior-deviation events | **0 / 106** | environment snapshots 0/106; exact tool attribution 0/106; bound expectation proof 0/106 |
| Trajectory-context pipeline-replay leads | **95 / 106** | lower-confidence tier; does **not** claim diagnosis lineage |
| Conservative strong-lineage candidates | **65 / 106** | 9 frozen rows + 56 unfrozen rows |
| Additional unfrozen strong-lineage candidate rows | **56** | rows, not independent cases |
| Novel strong-lineage independent groups beyond frozen coverage | **11** | recomputed from data, not hard-coded |
| Currently defensible independent research-case groups | **21** | groups containing at least one strong-lineage candidate |
| Retained frozen+novel inventory union | **26** | inventory union, not usable-case count |
| Pipeline-insufficient rows | **11 / 106** | evidence insufficient under current rules |
| Confirmed host diversity | **1** | openclaw; 6/106 rows unresolved |

## Corrections from prior versions

- The preliminary **27** was not validated. Recomputed results are: raw groups **32**, verified independent historical groups **31**, frozen retained groups **14**, frozen verified groups **13**, trajectory-context candidate groups **24**, and conservative usable strong-lineage research groups **21**.
- The first remediation count of **24** was trajectory-context-only. After requiring a matched `pain_diagnoses` strong chain, the defensible count is **21** independent groups.
- `cli` and `unknown` are sentinel IDs. They remain in inventory but never count as verified independent sources.
- The PRI-1328 admission probe is **not digest-bound** to this legacy snapshot because the snapshot has no formal manifest. Probe readiness is therefore unbound evidence and is not inherited here.
- Non-empty unbound WAL sidecars fail closed. In this input both WAL files are zero bytes (state: WAL 0 bytes; trajectory: WAL 0 bytes); SHM files are disclosed in JSON but are not used as evidence.

## Lineage validation

### Pain-level diagnosis-chain validation

| Status | Count / denominator |
|---|---:|
| matched | 71 / 106 |
| missing_pain_diagnosis_row | 25 / 106 |
| missing_pain_diagnosis_row_reverse_task_present | 10 / 106 |

The strong chain is `pain_diagnoses.pain_id = tasks.input_ref` plus a diagnostician task and corroborating diagnostic payload. `pain_events.runtime_task_id` is corroborating evidence, not the sole proof of lineage.

### pain_diagnoses row validation

| Status | Count / denominator |
|---|---:|
| matched | 71 / 83 |
| missing_pain_anchor | 12 / 83 |

## Evidence integrity

| Check | Count / denominator | Result |
|---|---:|---|
| Exact tool-turn attribution | **22851 / 22851 unavailable** | trajectory schema v2 has no `tool_calls.turn_id` |
| Blob references | **2** | 2 unverified; 0 digest-verified |
| Environment snapshots | **0 / 106** | table absent in schema v2 |
| Bound expectation-probe evidence | **0 / 106** | legacy snapshot cannot bind the probe manifest digest |
| Pain row validation | **86 valid, 20 invalid / 106** | invalid rows are mainly missing severity; no fabricated reason validation |
| Strict complete events | **0 / 106** | fail-closed result; standard not lowered |

## Strong-lineage candidate source groups beyond frozen samples

These are the conservative unfrozen candidates: trajectory context plus matched strong lineage. Full evidence is in JSON.

| # | Session/source group | Candidate rows | Frozen overlap? | Original Pain IDs |
|---:|---|---:|---|---|
| 1 | `79f5ffe4-6a1e-4654-a0a7-d046fe7d19f3` | 12 | novel | `pain_host_853952ce16c93130ea223efe284893b8bfdbee821064e07f0a195f2c3278f1e9`<br>`pain_host_9f5c758e5784a5d9603cb59560aebca1d2eb6f2408e87a2964bbce8e0f0339fe`<br>`pain_host_845c8ad230a11aa973fe9dc0385126dcf1f06da44b75c78011ca8f756e773d33`<br>`pain_host_b2c88df8ca8b21821450ecbb75b7dd37f7d936507a40aeadfed002451d31f95c`<br>`pain_host_0a97d1bb089f0412e02eae9650e573fbe0e2334f52ac2408db78a17b977f9f4e`<br>`pain_host_d64b011fb159a81468ad9c399260a5c434e963d0f5046197f1be871cc1211183`<br>`pain_host_332ac3b9939b3438f205a16026e1efd374ad8b43e3fbf58029283e18e0331568`<br>`pain_host_ead6a59eef50997112a7577ddd80a369163defb60f53f86dbeb6bf61554c7b5d`<br>`manual_1790067487410_7i6t4f9l`<br>`pain_host_a2c478b954693e7615aed840ff0d001a6f32d474c7a325c80581e9766cc5cc7e`<br>`pain_host_790f616e714f193be1c4db61e4387b025378fdab21c0318f34f129e6f597af7f`<br>`pain_host_8d69a37a1a82fba1f5186d0f9e5395bb9321d7d6215d7a22961516042b1ab7ba` |
| 2 | `d55dbfea-8441-4e15-9bbf-5b614edc8e70` | 10 | novel | `pain_host_b1525b9f94336da96b7c3e48f9ce5cbe783e8c51fc347554bb97d85bcd6900d4`<br>`pain_host_66c5554dab29ab98da703102ef98c1fdee5525fe34e9c7c4418227df5177a8c3`<br>`pain_host_c51dcc9c140406c47e1af8de709e3298c9c7e2078e55b6aaf9a26832fc098a08`<br>`pain_host_75697633c474dea9724f3a9615ea1eb9135d1d534cc23146de4b821cab961bd9`<br>`pain_host_252da6783400e5f244ef7c8198303da84dba44a38be1ce8a8e2dd2fc36e93cd1`<br>`pain_host_f583cdc56785a51084194653f0620d2e05525705f6928c37ceeb2668845d5a0a`<br>`pain_host_dbe6c68ac8d8966f9677dbc03f30bd1f2f217fa445df1eace10f690d519cd432`<br>`pain_host_f71ab0ad657d6f1904c95d7cd5d0a42886497ae64a9f4cfb0d708f21b3003c99`<br>`pain_host_14d21bf0ba250aeac5b206e30244b199f37601a2b6d631f816f80f200c937082`<br>`pain_host_0b89e2196b74b4c1fc8d883bb23073cbae7d1fdb2bc26109ec968aef888242f4` |
| 3 | `8e64912c-498d-4b0f-a633-78b8d8ef8712` | 7 | overlap | `manual_1789398236238_04iyw2k7`<br>`pain_host_cffdcb9f5d02576d1e211436008f124778b4564fb1cf0230cc96ef03faf0c2f1`<br>`pain_host_038c29c53be3403972a5715dc64cf0edb839aa453c1b9848196248c8371c887c`<br>`pain_host_198b8c4d901b5b083b7d29cc052fe3ee887cd428fe9f6c16e2ca80d18af76b0e`<br>`manual_1791305111674_1tnz9h1v`<br>`manual_1791307001264_45jwffrf`<br>`manual_1791313754449_nmgg5wum` |
| 4 | `pri768v5-s1` | 7 | overlap | `pain_host_828c0a8aac679a424b4fc6f0e3bb70ec34ebb84edcda572e5e5e97cc0429c045`<br>`manual_1791261022727_5e4p0u0q`<br>`manual_1791287962476_bcqgq75o`<br>`manual_1791288844898_srw1yzhs`<br>`manual_1791289408555_d5wmm8uu`<br>`manual_1791289769047_2ersegmq`<br>`manual_1791290153657_33ynv5qp` |
| 5 | `e5288f2e-cf25-4854-9fce-5ab877554c42` | 5 | overlap | `manual_1790554447496_uyaro3mo`<br>`manual_1790559957881_wk9qpg59`<br>`pain_host_619102ba382df5bb73c33f73f8ddc72ca492691935f4e7b4bde28aa18809bb09`<br>`pain_host_f483f4bc4ea76b36240a87bc573404ff5dff4710f8533bfffc451d8b25acd111`<br>`pain_host_b0bc62095956ee793cc32916cc7b384e829905794fe7208a781cd4d5b6d9b85b` |
| 6 | `00521544-ec32-462b-a87b-fc78000ace12` | 2 | overlap | `manual_1788415743052_os4aicut`<br>`manual_1788417947835_e99ujtms` |
| 7 | `232d812f-34f7-4125-bea3-2844369cd6bc` | 2 | overlap | `pain_host_6406fbff5ee282be2afb8d6d234af6054fd37ede688cd0be97760e212cd17e5f`<br>`pain_host_85731899e27e6d389b53c2e258029ac881190b1e35d3f82c5019032688e2992a` |
| 8 | `82177127-db59-4d49-b4bd-8fe9301e050e` | 1 | novel | `manual_1788578262338_kmpbt77v` |
| 9 | `ebf447e6-5fac-4f9f-b2fe-88a443e39f11` | 1 | novel | `manual_1788920022087_pjzfw9wt` |
| 10 | `c8563dab-27b5-4caf-b405-da178089a493` | 1 | novel | `manual_1789317326914_sj6p6a92` |
| 11 | `pri768-s1` | 1 | novel | `pain_host_a30c660f90e6a06a117075f34bb950969ad08f0a487a56cac3f0df40274acd7b` |
| 12 | `476a08c7-f559-437a-b47d-e94cc47c492f` | 1 | novel | `pain_host_e311e86dd2ba88d0f168491f51525191fb880f8759c502947bfbd0974a99c2a0` |
| 13 | `pri768v5-s3` | 1 | novel | `pain_host_2fe8dc414a442d49d99121b22dfb09b170401b05e936071cf3826d70715a6c7c` |
| 14 | `pri768v5-s4` | 1 | novel | `pain_host_9aabf5bab5777f8f0bd4b1e0dfe37d70d0f5571c3975c5fe2614744c538c32f4` |
| 15 | `05894efb-5424-4e4e-b99e-34adc585bd29` | 1 | overlap | `manual_1789987631196_h0rs2v3n` |
| 16 | `0d2e48c5-2a40-4fe8-b27f-b390d2fd2695` | 1 | novel | `pain_host_f31331de9908cd92da55ad27cc8fb1c5cc6855352db29b35ce070fa043a6052b` |
| 17 | `b4dfacf9-e431-4a02-acad-96e69ef92bc8` | 1 | novel | `pain_host_e361bdce8c942d0a2eb576ffb9ecb9e34f983327f1665a7f8a8d37c35bd3f04b` |
| 18 | `11a0dad7-c351-4f44-adbf-270686d1761a` | 1 | overlap | `manual_1794418012684_irykvcps` |

## Rows currently insufficient for pipeline replay

| Pain ID | Frozen sample | Session | Host | Pipeline status | Diagnosis status |
|---|---|---|---|---|---|
| `manual_1788265732489_9nexm9e6` | S01 | `cli` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788266915526_u5s94f40` | S08 | `cli` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788268409354_vautfk3l` | — | `406766c0-32c2-4888-afdb-947d285e5026` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788424714466_wmn09nli` | — | `cli` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788523406387_rwyk0e0y` | — | `71409f69-bf69-42d1-80a7-f81ef1f49dc7` | unknown | not_recoverable_host_or_trajectory_unavailable | missing_pain_diagnosis_row |
| `manual_1788526359876_r5xgtgu9` | — | `71409f69-bf69-42d1-80a7-f81ef1f49dc7` | unknown | not_recoverable_host_or_trajectory_unavailable | matched |
| `manual_1788609453041_dtmlftov` | — | `34a98742-8791-4742-a22a-0d7195d72774` | openclaw | not_recoverable_host_or_trajectory_unavailable | matched |
| `pain_1789213195082_79cf6674` | S16 | `5c5417e2-385e-43db-b444-d05c537fedba` | openclaw | not_recoverable_host_or_trajectory_unavailable | missing_pain_diagnosis_row |
| `pain_host_ce2de9e3844577a776d6a9de152d21f0f4a0b1e2862e8178556f303fcb86a1ed` | S11 | `488a19ee-309d-41a1-a1be-856c26204bf4` | openclaw | not_recoverable_host_or_trajectory_unavailable | missing_pain_diagnosis_row_reverse_task_present |
| `pain_host_c2901e988ee7a40fc43faea57c48447bb4b4b74b7a922a1b94de397374d31c52` | — | `be8eedae-bea1-4567-be34-70267e437871` | openclaw | not_recoverable_host_or_trajectory_unavailable | missing_pain_diagnosis_row_reverse_task_present |
| `pain_host_e8cf8c3dda07e598b0d4e26899e78e67f2e0c17a1b780bc172d2ea29dd06b29e` | — | `fb3d6e83-e358-4485-aa2b-d6dfed42ef81` | openclaw | not_recoverable_host_or_trajectory_unavailable | missing_pain_diagnosis_row_reverse_task_present |

## Largest data-quality problems

1. Environment snapshots: **0/106**; strict complete events remain **0**.
2. Exact tool-turn attribution unavailable for **22851/22851** calls.
3. Blob evidence cannot be digest-verified in this legacy snapshot (**2/2 references unverified**).
4. Sentinel/host attribution gaps: **3 sentinel rows**, **6 unresolved-host rows**.
5. Historical strong-chain incompleteness: only **71/106** Pain rows have matched strong pain-diagnosis lineage; **35/106** lack a pain_diagnosis row, of which **10** have reverse task evidence.
6. Pain row contract quality: **20/106** rows are invalid under the row validator, principally missing severity.

## Fastest credible path to 100 independent cases

History cannot reach 100: even the raw ceiling is 32 groups and the verified ceiling is 31. The conservative usable historical ceiling is **21** independent groups. Therefore at least **79** additional independent cases must be collected prospectively with environment snapshots, blob manifests, exact tool-turn attribution, host identity, and contemporaneous expectations.

Recommended sequence:

1. Prioritize the **11** novel strong-lineage groups beyond frozen coverage.
2. Treat the remaining trajectory-context-only rows as lower-confidence leads requiring lineage/evidence review, not as validated sample growth.
3. Use repeated rows within a source group only for within-session comparison, not independent-case counts.
4. Start prospective capture immediately; retrospective repair of missing environment/expectation evidence is not credible.

## Reproduction

The JSON is authoritative; this Markdown is generated from it. The audit used the legacy forensic snapshot, the full frozen dataset artifact whose digest matches the admission report, and exact override `--allow-legacy-baseline state=003,trajectory=2`. Databases were staged read-only copies; pre/post hashes and sidecar status are recorded in JSON. No raw user, Pain, assistant, or tool body text is emitted.
