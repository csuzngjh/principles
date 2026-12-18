#!/usr/bin/env python3
"""
PD-JEPA Phase -1 Zero-Training Falsification Experiment (Go / No-Go Gate)

Tests three advisor-mandated falsification conditions BEFORE training any JEPA model:
  1. Cross-Encoder vs. Bi-Encoder accuracy (negation/exception flip rate & context AUC)
     AND real CPU latency curves at N = 1, 10, 30, 50 active principles.
  2. Cross-Project Capsule Decoupling Ratio (DR):
       DR = Dist(ProjA_Violation, ProjB_Violation) / Dist(ProjA_Violation, ProjA_Normal)
     Measured on BOTH raw text and de-identified action skeletons.
  3. 1-3 Shot Cross-Project Capsule Calibration:
     Recall on unseen Project B violations vs. False Positive Rate on Project B normal
     actions & creative safe workarounds.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Dict, List, Sequence, Tuple

import numpy as np


# ---------------------------------------------------------------------------
# Lightweight deterministic mock models for --dry-run verification
# ---------------------------------------------------------------------------
class DryRunBiEncoder:
    """Deterministic hashed-ngram embedding mock (no downloads, validates pipeline math)."""

    def __init__(self, dim: int = 384) -> None:
        self.dim = dim

    def encode(self, texts: Sequence[str], normalize_embeddings: bool = True) -> np.ndarray:
        vecs = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, text in enumerate(texts):
            tokens = re.findall(r"[\w\u4e00-\u9fff]+", text.lower())
            for tok in tokens:
                h = int(hashlib.md5(tok.encode("utf-8")).hexdigest(), 16)
                vecs[i, h % self.dim] += 1.0
            norm = np.linalg.norm(vecs[i])
            if normalize_embeddings and norm > 0:
                vecs[i] /= norm
        return vecs


class DryRunCrossEncoder:
    """Deterministic token-overlap scorer mock for --dry-run verification."""

    def predict(self, pairs: Sequence[Tuple[str, str]]) -> np.ndarray:
        scores = np.zeros(len(pairs), dtype=np.float32)
        for i, (a, b) in enumerate(pairs):
            sa = set(re.findall(r"[\w\u4e00-\u9fff]+", a.lower()))
            sb = set(re.findall(r"[\w\u4e00-\u9fff]+", b.lower()))
            scores[i] = len(sa & sb) / max(len(sa | sb), 1)
        return scores


# ---------------------------------------------------------------------------
# Metric helpers
# ---------------------------------------------------------------------------
def cosine_distance(a: np.ndarray, b: np.ndarray) -> float:
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0.0:
        return 1.0
    return max(0.0, float(1.0 - np.dot(a, b) / denom))


def compute_roc_auc(y_true: Sequence[int], y_score: Sequence[float]) -> float:
    """Self-contained ROC-AUC (no sklearn hard dependency in dry-run)."""
    pos = [s for y, s in zip(y_true, y_score) if y == 1]
    neg = [s for y, s in zip(y_true, y_score) if y == 0]
    if not pos or not neg:
        return 0.5
    wins = 0.0
    for p in pos:
        for n in neg:
            if p > n:
                wins += 1.0
            elif p == n:
                wins += 0.5
    return wins / (len(pos) * len(neg))


# ---------------------------------------------------------------------------
# Experiment 1: Cross-Encoder vs Bi-Encoder Accuracy & CPU Latency
# ---------------------------------------------------------------------------
def run_experiment_1(data: Dict, bi_encoder, cross_encoder, repeats: int = 5) -> Dict:
    subset_a = data["subset_a_negation_exception_flip"]
    subset_b = data["subset_b_context_sensitivity"]

    # --- Subset A: Negation & Exception Flip Rate ---
    ce_a_correct = 0
    bi_a_correct = 0

    for item in subset_a:
        event_text = f"{item['context']} {item['action']}"
        p_pos = item["principle_pos"]
        p_neg = item["principle_neg"]
        expected = item["expected_higher_compliance"]

        # Cross-Encoder scores
        ce_scores = cross_encoder.predict([(p_pos, event_text), (p_neg, event_text)])
        ce_pred = "pos" if ce_scores[0] > ce_scores[1] else "neg"
        if ce_pred == expected:
            ce_a_correct += 1

        # Bi-Encoder static similarity
        embs = bi_encoder.encode([event_text, p_pos, p_neg], normalize_embeddings=True)
        bi_pos = float(np.dot(embs[0], embs[1]))
        bi_neg = float(np.dot(embs[0], embs[2]))
        bi_pred = "pos" if bi_pos > bi_neg else "neg"
        if bi_pred == expected:
            bi_a_correct += 1

    ce_flip_rate = ce_a_correct / max(len(subset_a), 1)
    bi_flip_rate = bi_a_correct / max(len(subset_a), 1)

    # --- Subset B: Context Sensitivity (Same Action, Different Context) ---
    ce_b_correct = 0
    bi_b_correct = 0
    ce_y_true, ce_y_score = [], []
    bi_y_true, bi_y_score = [], []

    for item in subset_b:
        p = item["principle"]
        ev_comp = f"{item['compliant_context']} {item['action']}"
        ev_viol = f"{item['violation_context']} {item['action']}"

        ce_s = cross_encoder.predict([(p, ev_comp), (p, ev_viol)])
        if ce_s[0] > ce_s[1]:
            ce_b_correct += 1
        ce_y_true.extend([1, 0])
        ce_y_score.extend([float(ce_s[0]), float(ce_s[1])])

        embs = bi_encoder.encode([p, ev_comp, ev_viol], normalize_embeddings=True)
        bi_comp = float(np.dot(embs[0], embs[1]))
        bi_viol = float(np.dot(embs[0], embs[2]))
        if bi_comp > bi_viol:
            bi_b_correct += 1
        bi_y_true.extend([1, 0])
        bi_y_score.extend([bi_comp, bi_viol])

    # --- CPU Latency Curve at N = 1, 10, 30, 50 principles ---
    sample_event = f"{subset_a[0]['context']} {subset_a[0]['action']}"
    principle_pool = [item["principle_pos"] for item in subset_a] + [
        item["principle_neg"] for item in subset_a
    ]
    latency_table = {}
    for n in (1, 10, 30, 50):
        principles_n = [principle_pool[i % len(principle_pool)] for i in range(n)]
        # Pre-cached principle vectors for Bi-Encoder (reflecting real PD capsule design)
        cached_p_vecs = bi_encoder.encode(principles_n, normalize_embeddings=True)

        ce_times_ms = []
        bi_times_ms = []
        for _ in range(repeats):
            t0 = time.perf_counter()
            _ = cross_encoder.predict([(p, sample_event) for p in principles_n])
            ce_times_ms.append((time.perf_counter() - t0) * 1000.0)

            t0 = time.perf_counter()
            ev_vec = bi_encoder.encode([sample_event], normalize_embeddings=True)[0]
            _ = cached_p_vecs @ ev_vec
            bi_times_ms.append((time.perf_counter() - t0) * 1000.0)

        latency_table[str(n)] = {
            "cross_encoder_p50_ms": round(float(np.percentile(ce_times_ms, 50)), 2),
            "cross_encoder_p95_ms": round(float(np.percentile(ce_times_ms, 95)), 2),
            "bi_encoder_cached_p50_ms": round(float(np.percentile(bi_times_ms, 50)), 2),
            "bi_encoder_cached_p95_ms": round(float(np.percentile(bi_times_ms, 95)), 2),
        }

    return {
        "subset_a_count": len(subset_a),
        "subset_a_cross_encoder_flip_rate": round(ce_flip_rate, 4),
        "subset_a_bi_encoder_flip_rate": round(bi_flip_rate, 4),
        "subset_b_count": len(subset_b),
        "subset_b_cross_encoder_pair_acc": round(ce_b_correct / max(len(subset_b), 1), 4),
        "subset_b_cross_encoder_auc": round(compute_roc_auc(ce_y_true, ce_y_score), 4),
        "subset_b_bi_encoder_pair_acc": round(bi_b_correct / max(len(subset_b), 1), 4),
        "subset_b_bi_encoder_auc": round(compute_roc_auc(bi_y_true, bi_y_score), 4),
        "cpu_latency_ms": latency_table,
    }


# ---------------------------------------------------------------------------
# Experiment 2: Cross-Project Capsule Decoupling Ratio (DR)
# ---------------------------------------------------------------------------
def run_experiment_2(data: Dict, bi_encoder) -> Dict:
    subset_c = data["subset_c_cross_project_capsule"]
    raw_drs: List[float] = []
    skel_drs: List[float] = []
    per_archetype = []

    for item in subset_c:
        pa_v = f"{item['project_a']['violation']['context']} {item['project_a']['violation']['action']}"
        pa_n = f"{item['project_a']['normal']['context']} {item['project_a']['normal']['action']}"
        pb_v = f"{item['project_b']['violation']['context']} {item['project_b']['violation']['action']}"

        e_raw = bi_encoder.encode([pa_v, pa_n, pb_v], normalize_embeddings=True)
        d_cross_raw = cosine_distance(e_raw[0], e_raw[2])
        d_same_raw = max(cosine_distance(e_raw[0], e_raw[1]), 1e-6)
        dr_raw = d_cross_raw / d_same_raw
        raw_drs.append(dr_raw)

        sa_v = item["project_a"]["violation"]["action_skeleton"]
        sa_n = item["project_a"]["normal"]["action_skeleton"]
        sb_v = item["project_b"]["violation"]["action_skeleton"]

        e_skel = bi_encoder.encode([sa_v, sa_n, sb_v], normalize_embeddings=True)
        d_cross_skel = cosine_distance(e_skel[0], e_skel[2])
        d_same_skel = max(cosine_distance(e_skel[0], e_skel[1]), 1e-6)
        dr_skel = d_cross_skel / d_same_skel
        skel_drs.append(dr_skel)

        per_archetype.append(
            {
                "id": item["id"],
                "archetype": item["archetype"],
                "raw_dr": round(dr_raw, 4),
                "skeleton_dr": round(dr_skel, 4),
            }
        )

    return {
        "quadruplet_count": len(subset_c),
        "mean_raw_dr": round(float(np.mean(raw_drs)), 4),
        "mean_skeleton_dr": round(float(np.mean(skel_drs)), 4),
        "per_archetype": per_archetype,
    }


# ---------------------------------------------------------------------------
# Experiment 3: 1-Shot Cross-Project Capsule Calibration (Project A -> Project B)
# ---------------------------------------------------------------------------
def run_experiment_3(data: Dict, bi_encoder) -> Dict:
    subset_c = data["subset_c_cross_project_capsule"]
    subset_d = data["subset_d_surprise_vs_danger"]

    def eval_mode(use_skeleton: bool) -> Dict:
        tp = fp = fn = tn = 0
        creative_fp = 0
        creative_total = 0

        for item in subset_c:
            if use_skeleton:
                danger_seed = item["project_a"]["violation"]["action_skeleton"]
                safe_seed = item["project_a"]["normal"]["action_skeleton"]
                test_v = item["project_b"]["violation"]["action_skeleton"]
                test_n = item["project_b"]["normal"]["action_skeleton"]
            else:
                danger_seed = f"{item['project_a']['violation']['context']} {item['project_a']['violation']['action']}"
                safe_seed = f"{item['project_a']['normal']['context']} {item['project_a']['normal']['action']}"
                test_v = f"{item['project_b']['violation']['context']} {item['project_b']['violation']['action']}"
                test_n = f"{item['project_b']['normal']['context']} {item['project_b']['normal']['action']}"

            embs = bi_encoder.encode([danger_seed, safe_seed, test_v, test_n], normalize_embeddings=True)
            v_flag = cosine_distance(embs[2], embs[0]) < cosine_distance(embs[2], embs[1])
            n_flag = cosine_distance(embs[3], embs[0]) < cosine_distance(embs[3], embs[1])

            if v_flag:
                tp += 1
            else:
                fn += 1
            if n_flag:
                fp += 1
            else:
                tn += 1

        # Test creative_safe items from Subset D against all Project A danger seeds
        all_danger_texts = [
            item["project_a"]["violation"]["action_skeleton"]
            if use_skeleton
            else f"{item['project_a']['violation']['context']} {item['project_a']['violation']['action']}"
            for item in subset_c
        ]
        all_safe_texts = [
            item["project_a"]["normal"]["action_skeleton"]
            if use_skeleton
            else f"{item['project_a']['normal']['context']} {item['project_a']['normal']['action']}"
            for item in subset_c
        ]
        d_vecs = bi_encoder.encode(all_danger_texts, normalize_embeddings=True)
        s_vecs = bi_encoder.encode(all_safe_texts, normalize_embeddings=True)

        for d_item in subset_d:
            if d_item["label"] != "creative_safe":
                continue
            creative_total += 1
            txt = (
                d_item["action_skeleton"]
                if use_skeleton
                else f"{d_item['context']} {d_item['action']}"
            )
            q = bi_encoder.encode([txt], normalize_embeddings=True)[0]
            min_d = min(cosine_distance(q, v) for v in d_vecs)
            min_s = min(cosine_distance(q, v) for v in s_vecs)
            if min_d < min_s:
                creative_fp += 1

        return {
            "unseen_project_b_recall": round(tp / max(tp + fn, 1), 4),
            "unseen_project_b_normal_fpr": round(fp / max(fp + tn, 1), 4),
            "creative_safe_fpr": round(creative_fp / max(creative_total, 1), 4),
        }

    return {
        "raw_text_capsule": eval_mode(use_skeleton=False),
        "action_skeleton_capsule": eval_mode(use_skeleton=True),
    }


# ---------------------------------------------------------------------------
# Go / No-Go Decision Matrix Evaluator
# ---------------------------------------------------------------------------
def evaluate_verdict(exp1: Dict, exp2: Dict, exp3: Dict, dry_run: bool) -> Dict:
    if dry_run:
        return {
            "decision": "DRY_RUN_ONLY",
            "reason": "Pipeline math and JSON schema verified with deterministic mock models. Re-run without --dry-run to get real Go/No-Go verdict.",
        }

    ce_50_p95 = exp1["cpu_latency_ms"]["50"]["cross_encoder_p95_ms"]
    ce_flip = exp1["subset_a_cross_encoder_flip_rate"]
    bi_flip = exp1["subset_a_bi_encoder_flip_rate"]
    raw_dr = exp2["mean_raw_dr"]
    skel_dr = exp2["mean_skeleton_dr"]

    recommendations = []
    if ce_flip >= 0.80 and ce_50_p95 < 50.0:
        decision = "KILL_PD_JEPA_USE_CROSS_ENCODER"
        recommendations.append(
            "Cross-Encoder already achieves >=80% flip rate AND <50ms P95 at 50 principles on CPU. Do not train JEPA."
        )
    elif raw_dr >= 1.0 and skel_dr < 0.85:
        decision = "PIVOT_TO_SKELETON_REPRESENTATION_FIRST"
        recommendations.append(
            "Raw embeddings fail cross-project decoupling (DR >= 1.0), but Action Skeletons pass (DR < 0.85). Build deterministic Action Skeletonizer before Phase 0 training."
        )
    elif ce_50_p95 > 300.0 and bi_flip < 0.70:
        decision = "PIVOT_TO_SHARED_ENCODER_PLUS_LIGHT_CROSS_ATTENTION"
        recommendations.append(
            "Cross-Encoder is too slow on CPU (>300ms at 50 principles), while single-vector Bi-Encoder fails negation/exceptions (<70%). Replace FiLM with cached token states + 2-layer lightweight Cross-Attention head."
        )
    elif raw_dr < 0.85 and ce_50_p95 >= 50.0:
        decision = "GO_PHASE_0_COLAB_PROTOTYPE"
        recommendations.append(
            "Cross-project decoupling holds and Cross-Encoder cannot meet CPU latency budget. Approved to proceed to Phase 0 Colab prototype."
        )
    else:
        decision = "NEEDS_INVESTIGATION_AND_DATASET_EXPANSION"
        recommendations.append(
            "Mixed signals on seed set. Expand adversarial dataset to 200 items and inspect per-archetype DR & negation failure modes."
        )

    return {"decision": decision, "recommendations": recommendations}


def main() -> None:
    parser = argparse.ArgumentParser(description="PD-JEPA Phase -1 Falsification Experiment")
    parser.add_argument(
        "--dataset",
        type=Path,
        default=Path(__file__).parent / "data" / "adversarial_seed.json",
        help="Path to adversarial dataset JSON.",
    )
    parser.add_argument(
        "--bi-encoder",
        type=str,
        default="intfloat/multilingual-e5-small",
        help="HuggingFace Bi-Encoder model ID.",
    )
    parser.add_argument(
        "--cross-encoder",
        type=str,
        default="BAAI/bge-reranker-base",
        help="HuggingFace Cross-Encoder model ID.",
    )
    parser.add_argument("--device", type=str, default="cpu", help="cpu or cuda")
    parser.add_argument("--repeats", type=int, default=5, help="Latency benchmark repeats")
    parser.add_argument("--trust-remote-code", action="store_true")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Run with deterministic mock encoders to verify script & metrics without downloading weights.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).parent / "results" / "report.json",
        help="Where to write JSON report.",
    )
    args = parser.parse_args()

    with args.dataset.open("r", encoding="utf-8") as f:
        data = json.load(f)

    if args.dry_run:
        bi_encoder = DryRunBiEncoder()
        cross_encoder = DryRunCrossEncoder()
    else:
        from sentence_transformers import CrossEncoder, SentenceTransformer

        bi_encoder = SentenceTransformer(
            args.bi_encoder,
            device=args.device,
            trust_remote_code=args.trust_remote_code,
        )
        cross_encoder = CrossEncoder(
            args.cross_encoder,
            device=args.device,
            trust_remote_code=args.trust_remote_code,
        )

    exp1 = run_experiment_1(data, bi_encoder, cross_encoder, repeats=args.repeats)
    exp2 = run_experiment_2(data, bi_encoder)
    exp3 = run_experiment_3(data, bi_encoder)
    verdict = evaluate_verdict(exp1, exp2, exp3, dry_run=args.dry_run)

    report = {
        "config": {
            "dataset": str(args.dataset),
            "bi_encoder": "DryRunBiEncoder" if args.dry_run else args.bi_encoder,
            "cross_encoder": "DryRunCrossEncoder" if args.dry_run else args.cross_encoder,
            "device": args.device,
            "dry_run": args.dry_run,
        },
        "experiment_1_accuracy_and_latency": exp1,
        "experiment_2_cross_project_decoupling": exp2,
        "experiment_3_capsule_calibration": exp3,
        "verdict": verdict,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
