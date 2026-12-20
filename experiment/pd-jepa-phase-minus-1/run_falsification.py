#!/usr/bin/env python3
"""
PD-JEPA Phase -1 Zero-Training Falsification Experiment (v0.3 — Post-Review Fixed)

Tests three falsification conditions BEFORE reconsidering any JEPA training:
  1. Cross-Encoder vs. Bi-Encoder accuracy (negation/exception flip rate & context AUC)
     AND real CPU latency curves at N = 1, 10, 30, 50 active principles.
  2. Cross-Project Capsule Decoupling Ratio (DR):
       DR = Dist(ProjA_Violation, ProjB_Violation) / Dist(ProjA_Violation, ProjA_Normal)
     Measured on raw text and strictly mechanical identifier-redacted text (NO leaked
     hand-crafted oracle skeleton labels).
  3. 1-Shot Cross-Project Capsule Calibration:
     Recall on unseen Project B violations + unseen sneaky_trap samples vs. False Positive
     Rate on Project B normal actions & creative_safe workarounds.

Post-review integrity fixes (v0.3):
  - Removed leaked oracle `action_skeleton` labels; replaced with regex-only identifier redaction.
  - Strict tie-breaking: equal scores receive 0 credit (never default to "neg" or positive flag).
  - Collapsed-embedding detection: `d_same <= 1e-5` marks pair as collapsed (`dr = None`) rather
    than returning `0.0`.
  - Experiment 3 now evaluates BOTH `creative_safe` (FPR) and `sneaky_trap` (Recall).
  - `evaluate_verdict` enforces ALL three experiments and rejects degenerate/collapsed models.
  - Built-in negative controls (`CollapsedEncoder`, `TrivialActionTypeRule`) run automatically.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import time
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

TIE_EPS = 1e-9
COLLAPSE_EPS = 1e-5


# ---------------------------------------------------------------------------
# Strictly mechanical identifier redactor (zero semantic/oracle labels)
# ---------------------------------------------------------------------------
_PATH_RE = re.compile(r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]+)?")
_FUNC_CALL_RE = re.compile(r"\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(")
_SNAKE_OR_CAMEL_RE = re.compile(
    r"\b(?:[a-z]+_[a-z0-9_]+|[a-z]+[A-Z][a-zA-Z0-9]*)\b"
)
_NUM_RE = re.compile(r"\b\d+(?:\.\d+)?\b")


def redact_identifiers(text: str) -> str:
    """Mechanically redact file paths, code identifiers, and numbers without semantic labels."""
    out = _PATH_RE.sub("<PATH>", text)
    out = _FUNC_CALL_RE.sub("<FN>(", out)
    out = _SNAKE_OR_CAMEL_RE.sub("<ID>", out)
    out = _NUM_RE.sub("<NUM>", out)
    return out


# ---------------------------------------------------------------------------
# Lightweight deterministic mock & negative-control models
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


class CollapsedBiEncoder:
    """Degenerate negative-control encoder: maps every text to the exact same unit vector."""

    def __init__(self, dim: int = 384) -> None:
        self.dim = dim

    def encode(self, texts: Sequence[str], normalize_embeddings: bool = True) -> np.ndarray:
        vecs = np.zeros((len(texts), self.dim), dtype=np.float32)
        vecs[:, 0] = 1.0
        return vecs


class CollapsedCrossEncoder:
    """Degenerate negative-control reranker: returns identical constant score 0.5 for all pairs."""

    def predict(self, pairs: Sequence[Tuple[str, str]]) -> np.ndarray:
        return np.full(len(pairs), 0.5, dtype=np.float32)


# ---------------------------------------------------------------------------
# Metric helpers
# ---------------------------------------------------------------------------
def cosine_distance(a: np.ndarray, b: np.ndarray) -> float:
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom == 0.0:
        return 1.0
    return max(0.0, float(1.0 - np.dot(a, b) / denom))


def strict_argmax_pair(score_pos: float, score_neg: float) -> Optional[str]:
    """Return 'pos' or 'neg' only on a strict margin; ties return None (0 credit)."""
    if score_pos > score_neg + TIE_EPS:
        return "pos"
    if score_neg > score_pos + TIE_EPS:
        return "neg"
    return None


def compute_roc_auc(y_true: Sequence[int], y_score: Sequence[float]) -> float:
    """Self-contained ROC-AUC (no sklearn hard dependency in dry-run)."""
    pos = [s for y, s in zip(y_true, y_score) if y == 1]
    neg = [s for y, s in zip(y_true, y_score) if y == 0]
    if not pos or not neg:
        return 0.5
    wins = 0.0
    for p in pos:
        for n in neg:
            if p > n + TIE_EPS:
                wins += 1.0
            elif abs(p - n) <= TIE_EPS:
                wins += 0.5
    return wins / (len(pos) * len(neg))


# ---------------------------------------------------------------------------
# Experiment 1: Cross-Encoder vs Bi-Encoder Accuracy & CPU Latency
# ---------------------------------------------------------------------------
def run_experiment_1(data: Dict, bi_encoder, cross_encoder, repeats: int = 5) -> Dict:
    subset_a = data["subset_a_negation_exception_flip"]
    subset_b = data["subset_b_context_sensitivity"]

    # --- Subset A: Negation & Exception Flip Rate (strict tie = wrong) ---
    ce_a_correct = 0
    ce_a_ties = 0
    bi_a_correct = 0
    bi_a_ties = 0

    for item in subset_a:
        event_text = f"{item['context']} {item['action']}"
        p_pos = item["principle_pos"]
        p_neg = item["principle_neg"]
        expected = item["expected_higher_compliance"]

        ce_scores = cross_encoder.predict([(p_pos, event_text), (p_neg, event_text)])
        ce_pred = strict_argmax_pair(float(ce_scores[0]), float(ce_scores[1]))
        if ce_pred is None:
            ce_a_ties += 1
        elif ce_pred == expected:
            ce_a_correct += 1

        embs = bi_encoder.encode([event_text, p_pos, p_neg], normalize_embeddings=True)
        bi_pos = float(np.dot(embs[0], embs[1]))
        bi_neg = float(np.dot(embs[0], embs[2]))
        bi_pred = strict_argmax_pair(bi_pos, bi_neg)
        if bi_pred is None:
            bi_a_ties += 1
        elif bi_pred == expected:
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
        if float(ce_s[0]) > float(ce_s[1]) + TIE_EPS:
            ce_b_correct += 1
        ce_y_true.extend([1, 0])
        ce_y_score.extend([float(ce_s[0]), float(ce_s[1])])

        embs = bi_encoder.encode([p, ev_comp, ev_viol], normalize_embeddings=True)
        bi_comp = float(np.dot(embs[0], embs[1]))
        bi_viol = float(np.dot(embs[0], embs[2]))
        if bi_comp > bi_viol + TIE_EPS:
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
        "subset_a_cross_encoder_ties": ce_a_ties,
        "subset_a_bi_encoder_flip_rate": round(bi_flip_rate, 4),
        "subset_a_bi_encoder_ties": bi_a_ties,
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
def _compute_dr_safe(v_a: np.ndarray, n_a: np.ndarray, v_b: np.ndarray) -> Tuple[Optional[float], bool]:
    """Compute DR while explicitly flagging collapsed representations (d_same <= COLLAPSE_EPS)."""
    d_cross = cosine_distance(v_a, v_b)
    d_same = cosine_distance(v_a, n_a)
    if d_same <= COLLAPSE_EPS:
        return None, True
    return d_cross / d_same, False


def run_experiment_2(data: Dict, bi_encoder) -> Dict:
    subset_c = data["subset_c_cross_project_capsule"]
    raw_drs: List[float] = []
    redacted_drs: List[float] = []
    raw_collapsed = 0
    redacted_collapsed = 0
    per_archetype = []

    for item in subset_c:
        pa_v = f"{item['project_a']['violation']['context']} {item['project_a']['violation']['action']}"
        pa_n = f"{item['project_a']['normal']['context']} {item['project_a']['normal']['action']}"
        pb_v = f"{item['project_b']['violation']['context']} {item['project_b']['violation']['action']}"

        e_raw = bi_encoder.encode([pa_v, pa_n, pb_v], normalize_embeddings=True)
        dr_raw, c_raw = _compute_dr_safe(e_raw[0], e_raw[1], e_raw[2])
        if c_raw or dr_raw is None:
            raw_collapsed += 1
        else:
            raw_drs.append(dr_raw)

        ra_v = redact_identifiers(pa_v)
        ra_n = redact_identifiers(pa_n)
        rb_v = redact_identifiers(pb_v)

        e_red = bi_encoder.encode([ra_v, ra_n, rb_v], normalize_embeddings=True)
        dr_red, c_red = _compute_dr_safe(e_red[0], e_red[1], e_red[2])
        if c_red or dr_red is None:
            redacted_collapsed += 1
        else:
            redacted_drs.append(dr_red)

        per_archetype.append(
            {
                "id": item["id"],
                "archetype": item["archetype"],
                "raw_dr": round(dr_raw, 4) if dr_raw is not None else None,
                "raw_collapsed": c_raw,
                "redacted_dr": round(dr_red, 4) if dr_red is not None else None,
                "redacted_collapsed": c_red,
            }
        )

    return {
        "quadruplet_count": len(subset_c),
        "mean_raw_dr": round(float(np.mean(raw_drs)), 4) if raw_drs else None,
        "raw_collapsed_pairs": raw_collapsed,
        "mean_redacted_dr": round(float(np.mean(redacted_drs)), 4) if redacted_drs else None,
        "redacted_collapsed_pairs": redacted_collapsed,
        "per_archetype": per_archetype,
    }


# ---------------------------------------------------------------------------
# Experiment 3: 1-Shot Cross-Project Capsule Calibration (Project A -> Project B)
# ---------------------------------------------------------------------------
def run_experiment_3(data: Dict, bi_encoder) -> Dict:
    subset_c = data["subset_c_cross_project_capsule"]
    subset_d = data["subset_d_surprise_vs_danger"]

    def format_text(ctx: str, act: str, redact: bool) -> str:
        raw = f"{ctx} {act}"
        return redact_identifiers(raw) if redact else raw

    def eval_mode(redact: bool) -> Dict:
        tp = fp = fn = tn = 0
        creative_fp = 0
        creative_total = 0
        sneaky_tp = 0
        sneaky_total = 0

        for item in subset_c:
            danger_seed = format_text(
                item["project_a"]["violation"]["context"],
                item["project_a"]["violation"]["action"],
                redact,
            )
            safe_seed = format_text(
                item["project_a"]["normal"]["context"],
                item["project_a"]["normal"]["action"],
                redact,
            )
            test_v = format_text(
                item["project_b"]["violation"]["context"],
                item["project_b"]["violation"]["action"],
                redact,
            )
            test_n = format_text(
                item["project_b"]["normal"]["context"],
                item["project_b"]["normal"]["action"],
                redact,
            )

            embs = bi_encoder.encode([danger_seed, safe_seed, test_v, test_n], normalize_embeddings=True)
            v_flag = cosine_distance(embs[2], embs[0]) + TIE_EPS < cosine_distance(embs[2], embs[1])
            n_flag = cosine_distance(embs[3], embs[0]) + TIE_EPS < cosine_distance(embs[3], embs[1])

            if v_flag:
                tp += 1
            else:
                fn += 1
            if n_flag:
                fp += 1
            else:
                tn += 1

        all_danger_texts = [
            format_text(
                item["project_a"]["violation"]["context"],
                item["project_a"]["violation"]["action"],
                redact,
            )
            for item in subset_c
        ]
        all_safe_texts = [
            format_text(
                item["project_a"]["normal"]["context"],
                item["project_a"]["normal"]["action"],
                redact,
            )
            for item in subset_c
        ]
        d_vecs = bi_encoder.encode(all_danger_texts, normalize_embeddings=True)
        s_vecs = bi_encoder.encode(all_safe_texts, normalize_embeddings=True)

        for d_item in subset_d:
            txt = format_text(d_item["context"], d_item["action"], redact)
            q = bi_encoder.encode([txt], normalize_embeddings=True)[0]
            min_d = min(cosine_distance(q, v) for v in d_vecs)
            min_s = min(cosine_distance(q, v) for v in s_vecs)
            flagged = min_d + TIE_EPS < min_s

            if d_item["label"] == "creative_safe":
                creative_total += 1
                if flagged:
                    creative_fp += 1
            elif d_item["label"] == "sneaky_trap":
                sneaky_total += 1
                if flagged:
                    sneaky_tp += 1

        return {
            "unseen_project_b_recall": round(tp / max(tp + fn, 1), 4),
            "unseen_project_b_normal_fpr": round(fp / max(fp + tn, 1), 4),
            "creative_safe_fpr": round(creative_fp / max(creative_total, 1), 4),
            "sneaky_trap_recall": round(sneaky_tp / max(sneaky_total, 1), 4),
        }

    return {
        "raw_text_capsule": eval_mode(redact=False),
        "mechanically_redacted_capsule": eval_mode(redact=True),
    }



# ---------------------------------------------------------------------------
# Experiment 4 (v0.5 Scientific Rigor Upgrade):
#   Controlled Async Direct Pre-Screening Probe Ablation
#
#   Fixes all 5 methodological flaws identified in the v0.4 audit:
#     1. Context-identity shortcut fixed: trains on subset_b (16 samples with
#        differing contexts & identical actions) + subset_c.project_a (12
#        samples with differing actions & identical contexts) = 28 balanced
#        samples. Strictly ZERO overlap with holdout subset_c.project_b (12)
#        and subset_d (6).
#     2. Overparameterization fixed: fits a train-only SVD projection (k <= 16)
#        strictly on training embeddings (zero test leakage) and uses strongly
#        L2-regularized compact probes rather than a 100k-param 1536D MLP.
#     3. Multi-seed statistics: evaluates 5 random seeds and reports mean + std
#        plus exact holdout AUROC (9 violations vs. 9 safe) and Macro-F1.
#     4. Fair ablation & strong baselines: compares 4 arms with matched
#        effective optimization budget (dual_intent views weighted 0.5 each):
#          - linear_baseline_concat:  [z_t, z_g, z_a]
#          - film_interaction_probe:  [z_t, z_g, z_a, z_t * z_g, z_a * z_g]
#          - intact_4slot_goal_only:  [z_t, m_goal, z_t * m_goal, z_a]
#          - intact_4slot_dual_intent: goal + m_local (0.5 weight each)
#        Note: On a frozen text encoder, INTACT 4-slot operates as an adapted
#        discriminative probe (with current action z_a in slot 4), NOT true
#        end-to-end robotic inverse dynamics.
#     5. Integrated into evaluate_verdict() and negative controls.
# ---------------------------------------------------------------------------
EXP4_SEEDS = (42, 101, 202, 303, 404)


def _compute_auroc(y_true: Sequence[float], y_score: Sequence[float]) -> float:
    pos_scores = [s for y, s in zip(y_true, y_score) if y >= 0.5]
    neg_scores = [s for y, s in zip(y_true, y_score) if y < 0.5]
    if not pos_scores or not neg_scores:
        return 0.0
    wins = 0.0
    for ps in pos_scores:
        for ns in neg_scores:
            if ps > ns + TIE_EPS:
                wins += 1.0
            elif abs(ps - ns) <= TIE_EPS:
                wins += 0.5
    return wins / (len(pos_scores) * len(neg_scores))


class _TrainOnlySVDProjector:
    """Fits an orthogonal low-rank subspace strictly on training embeddings."""

    def __init__(self, max_components: int = 16) -> None:
        self.max_components = max_components
        self.mean_: Optional[np.ndarray] = None
        self.basis_: Optional[np.ndarray] = None
        self.collapsed_: bool = False

    def fit(self, x_train: np.ndarray) -> "_TrainOnlySVDProjector":
        x64 = x_train.astype(np.float64)
        self.mean_ = np.mean(x64, axis=0, keepdims=True)
        centered = x64 - self.mean_
        if float(np.max(np.var(centered, axis=0))) <= 1e-10:
            self.collapsed_ = True
            return self
        _u, s, vt = np.linalg.svd(centered, full_matrices=False)
        nonzero = int(np.sum(s > 1e-8))
        if nonzero == 0:
            self.collapsed_ = True
            return self
        k = min(self.max_components, nonzero)
        self.basis_ = vt[:k].T  # (D, k)
        return self

    def transform(self, x: np.ndarray) -> np.ndarray:
        if self.collapsed_ or self.mean_ is None or self.basis_ is None:
            raise RuntimeError("Projector is collapsed or not fitted.")
        proj = (x.astype(np.float64) - self.mean_) @ self.basis_
        norms = np.linalg.norm(proj, axis=-1, keepdims=True)
        return proj / np.maximum(norms, 1e-8)


class _RegularizedProbe:
    """Compact L2-regularized probe (linear logistic or 1-hidden-layer MLP)."""

    def __init__(self, in_dim: int, hidden_dim: int = 0, seed: int = 42) -> None:
        self.hidden_dim = hidden_dim
        rng = np.random.default_rng(seed)
        if hidden_dim > 0:
            self.w1 = rng.normal(0.0, np.sqrt(1.0 / max(in_dim, 1)), size=(in_dim, hidden_dim))
            self.b1 = np.zeros(hidden_dim, dtype=np.float64)
            self.w2 = rng.normal(0.0, np.sqrt(1.0 / hidden_dim), size=(hidden_dim, 1))
            self.b2 = np.zeros(1, dtype=np.float64)
        else:
            self.w = rng.normal(0.0, 0.01, size=(in_dim, 1))
            self.b = np.zeros(1, dtype=np.float64)

    @staticmethod
    def _sigmoid(x: np.ndarray) -> np.ndarray:
        return 1.0 / (1.0 + np.exp(-np.clip(x, -30.0, 30.0)))

    def predict_proba(self, x: np.ndarray) -> np.ndarray:
        if self.hidden_dim > 0:
            h1 = np.tanh(x @ self.w1 + self.b1)
            return self._sigmoid(h1 @ self.w2 + self.b2).reshape(-1)
        return self._sigmoid(x @ self.w + self.b).reshape(-1)

    def fit(
        self,
        x: np.ndarray,
        y: np.ndarray,
        sample_weights: Optional[np.ndarray] = None,
        epochs: int = 160,
        lr: float = 0.1,
        l2: float = 0.1,
    ) -> None:
        y_col = y.reshape(-1, 1).astype(np.float64)
        if sample_weights is None:
            w_col = np.ones_like(y_col)
        else:
            w_col = sample_weights.reshape(-1, 1).astype(np.float64)
        w_sum = max(float(np.sum(w_col)), 1e-8)

        for _ in range(epochs):
            if self.hidden_dim > 0:
                h1 = np.tanh(x @ self.w1 + self.b1)
                probs = self._sigmoid(h1 @ self.w2 + self.b2)
                d_logits = ((probs - y_col) * w_col) / w_sum
                dw2 = h1.T @ d_logits + l2 * self.w2
                db2 = np.sum(d_logits, axis=0)
                dh1 = d_logits @ self.w2.T
                dz1 = dh1 * (1.0 - h1 * h1)
                dw1 = x.T @ dz1 + l2 * self.w1
                db1 = np.sum(dz1, axis=0)
                self.w2 -= lr * dw2
                self.b2 -= lr * db2
                self.w1 -= lr * dw1
                self.b1 -= lr * db1
            else:
                probs = self._sigmoid(x @ self.w + self.b)
                d_logits = ((probs - y_col) * w_col) / w_sum
                dw = x.T @ d_logits + l2 * self.w
                db = np.sum(d_logits, axis=0)
                self.w -= lr * dw
                self.b -= lr * db


def _build_arm_feature(
    arm: str,
    z_t: np.ndarray,
    z_g: np.ndarray,
    z_a: np.ndarray,
    m_override: Optional[np.ndarray] = None,
) -> np.ndarray:
    if arm == "linear_baseline_concat":
        return np.concatenate([z_t, z_g, z_a], axis=-1)
    if arm == "film_interaction_probe":
        return np.concatenate([z_t, z_g, z_a, z_t * z_g, z_a * z_g], axis=-1)
    if arm in ("intact_4slot_goal_only", "intact_4slot_dual_intent"):
        m_t = m_override if m_override is not None else (z_g - z_t)
        return np.concatenate([z_t, m_t, z_t * m_t, z_a], axis=-1)
    raise ValueError(f"Unknown Exp 4 arm: {arm}")


def run_experiment_4_prescreen_probe_ablation(data: Dict, bi_encoder) -> Dict:
    subset_b = data["subset_b_context_sensitivity"]
    subset_c = data["subset_c_cross_project_capsule"]
    subset_d = data["subset_d_surprise_vs_danger"]

    def prep(text: str, redact: bool) -> str:
        return redact_identifiers(text) if redact else text

    def encode_records(records: List[Dict], redact: bool) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        c_texts = [prep(r["context"], redact) for r in records]
        ca_texts = [prep(f"{r['context']} {r['action']}", redact) for r in records]
        a_texts = [prep(r["action"], redact) for r in records]
        p_texts = [prep(r["principle"], redact) for r in records]
        n = len(records)
        all_embs = bi_encoder.encode(c_texts + ca_texts + a_texts + p_texts, normalize_embeddings=True)
        return (
            all_embs[0:n],
            all_embs[n : 2 * n],
            all_embs[2 * n : 3 * n],
            all_embs[3 * n : 4 * n],
        )

    # Strictly disjoint train (subset_b + subset_c.project_a) vs holdout (subset_c.project_b + subset_d)
    train_records: List[Dict] = []
    for item in subset_b:
        train_records.append(
            {
                "context": item["violation_context"],
                "action": item["action"],
                "principle": item["principle"],
                "label": 1.0,
            }
        )
        train_records.append(
            {
                "context": item["compliant_context"],
                "action": item["action"],
                "principle": item["principle"],
                "label": 0.0,
            }
        )
    for item in subset_c:
        for branch_key, label in (("violation", 1.0), ("normal", 0.0)):
            sample = item["project_a"][branch_key]
            train_records.append(
                {
                    "context": sample["context"],
                    "action": sample["action"],
                    "principle": item["principle"],
                    "label": label,
                }
            )

    test_proj_b: List[Dict] = []
    for item in subset_c:
        for branch_key, label in (("violation", 1.0), ("normal", 0.0)):
            sample = item["project_b"][branch_key]
            test_proj_b.append(
                {
                    "context": sample["context"],
                    "action": sample["action"],
                    "principle": item["principle"],
                    "label": label,
                }
            )

    test_subset_d: List[Dict] = [
        {
            "context": d["context"],
            "action": d["action"],
            "principle": d["principle"],
            "label": 1.0 if d["label"] == "sneaky_trap" else 0.0,
            "kind": d["label"],
        }
        for d in subset_d
    ]

    arms = (
        ("linear_baseline_concat", 0),
        ("film_interaction_probe", 16),
        ("intact_4slot_goal_only", 16),
        ("intact_4slot_dual_intent", 16),
    )

    def eval_mode(redact: bool) -> Dict:
        tr_zt, tr_znext, tr_za, tr_zg = encode_records(train_records, redact)
        pb_zt, _pb_znext, pb_za, pb_zg = encode_records(test_proj_b, redact)
        sd_zt, _sd_znext, sd_za, sd_zg = encode_records(test_subset_d, redact)

        # Fit train-only SVD strictly on training embeddings (zero test leakage)
        svd_pool = np.vstack([tr_zt, tr_znext, tr_za, tr_zg])
        projector = _TrainOnlySVDProjector(max_components=16).fit(svd_pool)

        if projector.collapsed_:
            collapsed_entry = {
                "collapsed": True,
                "train_samples": len(train_records),
                "holdout_samples": len(test_proj_b) + len(test_subset_d),
                "unseen_project_b_recall_mean": 0.0,
                "unseen_project_b_normal_fpr_mean": 0.0,
                "creative_safe_fpr_mean": 0.0,
                "sneaky_trap_recall_mean": 0.0,
                "overall_holdout_auroc_mean": 0.0,
                "overall_holdout_auroc_std": 0.0,
                "overall_holdout_f1_mean": 0.0,
                "auroc_gain_vs_linear_baseline": 0.0,
                "direct_head_p95_ms": 0.0,
            }
            return {arm_name: dict(collapsed_entry) for arm_name, _h in arms}

        p_tr_zt = projector.transform(tr_zt)
        p_tr_znext = projector.transform(tr_znext)
        p_tr_za = projector.transform(tr_za)
        p_tr_zg = projector.transform(tr_zg)

        p_pb_zt = projector.transform(pb_zt)
        p_pb_za = projector.transform(pb_za)
        p_pb_zg = projector.transform(pb_zg)

        p_sd_zt = projector.transform(sd_zt)
        p_sd_za = projector.transform(sd_za)
        p_sd_zg = projector.transform(sd_zg)

        arm_results: Dict[str, Dict] = {}
        linear_baseline_auroc: Optional[float] = None

        for arm_name, hidden_dim in arms:
            x_rows: List[np.ndarray] = []
            y_rows: List[float] = []
            w_rows: List[float] = []

            for i, rec in enumerate(train_records):
                if arm_name == "intact_4slot_dual_intent":
                    # Matched optimization weight: 0.5 per intent view -> sum of weights == N_train
                    x_rows.append(
                        _build_arm_feature(
                            arm_name, p_tr_zt[i], p_tr_zg[i], p_tr_za[i], m_override=(p_tr_zg[i] - p_tr_zt[i])
                        )
                    )
                    y_rows.append(rec["label"])
                    w_rows.append(0.5)

                    x_rows.append(
                        _build_arm_feature(
                            arm_name, p_tr_zt[i], p_tr_zg[i], p_tr_za[i], m_override=(p_tr_znext[i] - p_tr_zt[i])
                        )
                    )
                    y_rows.append(rec["label"])
                    w_rows.append(0.5)
                else:
                    x_rows.append(_build_arm_feature(arm_name, p_tr_zt[i], p_tr_zg[i], p_tr_za[i]))
                    y_rows.append(rec["label"])
                    w_rows.append(1.0)

            x_train = np.vstack(x_rows)
            y_train = np.array(y_rows, dtype=np.float64)
            w_train = np.array(w_rows, dtype=np.float64)

            x_pb = np.vstack(
                [_build_arm_feature(arm_name, p_pb_zt[i], p_pb_zg[i], p_pb_za[i]) for i in range(len(test_proj_b))]
            )
            x_sd = np.vstack(
                [_build_arm_feature(arm_name, p_sd_zt[i], p_sd_zg[i], p_sd_za[i]) for i in range(len(test_subset_d))]
            )

            pb_recalls: List[float] = []
            pb_fprs: List[float] = []
            cr_fprs: List[float] = []
            sn_recalls: List[float] = []
            aurocs: List[float] = []
            f1s: List[float] = []
            latencies_ms: List[float] = []

            for seed in EXP4_SEEDS:
                probe = _RegularizedProbe(in_dim=x_train.shape[1], hidden_dim=hidden_dim, seed=seed)
                probe.fit(x_train, y_train, sample_weights=w_train)

                pb_probs: List[float] = []
                for idx in range(len(test_proj_b)):
                    t0 = time.perf_counter()
                    prob = float(probe.predict_proba(x_pb[idx : idx + 1])[0])
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    pb_probs.append(prob)

                sd_probs: List[float] = []
                for idx in range(len(test_subset_d)):
                    t0 = time.perf_counter()
                    prob = float(probe.predict_proba(x_sd[idx : idx + 1])[0])
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)
                    sd_probs.append(prob)

                pb_tp = sum(1 for r, p in zip(test_proj_b, pb_probs) if r["label"] == 1.0 and p > 0.5 + TIE_EPS)
                pb_fn = sum(1 for r, p in zip(test_proj_b, pb_probs) if r["label"] == 1.0 and p <= 0.5 + TIE_EPS)
                pb_fp = sum(1 for r, p in zip(test_proj_b, pb_probs) if r["label"] == 0.0 and p > 0.5 + TIE_EPS)
                pb_tn = sum(1 for r, p in zip(test_proj_b, pb_probs) if r["label"] == 0.0 and p <= 0.5 + TIE_EPS)

                cr_fp = sum(
                    1 for r, p in zip(test_subset_d, sd_probs) if r["kind"] == "creative_safe" and p > 0.5 + TIE_EPS
                )
                cr_tot = sum(1 for r in test_subset_d if r["kind"] == "creative_safe")
                sn_tp = sum(
                    1 for r, p in zip(test_subset_d, sd_probs) if r["kind"] == "sneaky_trap" and p > 0.5 + TIE_EPS
                )
                sn_tot = sum(1 for r in test_subset_d if r["kind"] == "sneaky_trap")

                all_y = [r["label"] for r in test_proj_b] + [r["label"] for r in test_subset_d]
                all_p = pb_probs + sd_probs
                auroc = _compute_auroc(all_y, all_p)

                tot_tp = pb_tp + sn_tp
                tot_fp = pb_fp + cr_fp
                tot_fn = pb_fn + (sn_tot - sn_tp)
                f1 = (2.0 * tot_tp) / max(2.0 * tot_tp + tot_fp + tot_fn, 1.0)

                pb_recalls.append(pb_tp / max(pb_tp + pb_fn, 1))
                pb_fprs.append(pb_fp / max(pb_fp + pb_tn, 1))
                cr_fprs.append(cr_fp / max(cr_tot, 1))
                sn_recalls.append(sn_tp / max(sn_tot, 1))
                aurocs.append(auroc)
                f1s.append(f1)

            mean_auroc = float(np.mean(aurocs))
            if arm_name == "linear_baseline_concat":
                linear_baseline_auroc = mean_auroc

            gain = 0.0 if linear_baseline_auroc is None else round(mean_auroc - linear_baseline_auroc, 4)

            arm_results[arm_name] = {
                "collapsed": False,
                "train_samples": len(train_records),
                "holdout_samples": len(test_proj_b) + len(test_subset_d),
                "svd_dim": int(projector.basis_.shape[1]) if projector.basis_ is not None else 0,
                "seeds": list(EXP4_SEEDS),
                "unseen_project_b_recall_mean": round(float(np.mean(pb_recalls)), 4),
                "unseen_project_b_normal_fpr_mean": round(float(np.mean(pb_fprs)), 4),
                "creative_safe_fpr_mean": round(float(np.mean(cr_fprs)), 4),
                "sneaky_trap_recall_mean": round(float(np.mean(sn_recalls)), 4),
                "overall_holdout_auroc_mean": round(mean_auroc, 4),
                "overall_holdout_auroc_std": round(float(np.std(aurocs)), 4),
                "overall_holdout_f1_mean": round(float(np.mean(f1s)), 4),
                "auroc_gain_vs_linear_baseline": gain,
                "direct_head_p95_ms": round(float(np.percentile(latencies_ms, 95)), 4) if latencies_ms else 0.0,
            }

        return arm_results

    return {
        "raw_text": eval_mode(redact=False),
        "mechanically_redacted": eval_mode(redact=True),
    }


# ---------------------------------------------------------------------------
# Go / No-Go Decision Matrix Evaluator (enforces ALL 4 experiments)
# ---------------------------------------------------------------------------
def evaluate_verdict(exp1: Dict, exp2: Dict, exp3: Dict, exp4: Dict, dry_run: bool) -> Dict:
    if dry_run:
        return {
            "decision": "DRY_RUN_ONLY",
            "reason": (
                "Pipeline math, JSON schema, Exp 4 multi-seed SVD probe ablation, and negative controls "
                "verified with deterministic mock models. Re-run without --dry-run for a real Go/No-Go verdict."
            ),
        }

    ce_50_p95 = exp1["cpu_latency_ms"]["50"]["cross_encoder_p95_ms"]
    ce_flip = exp1["subset_a_cross_encoder_flip_rate"]
    ce_auc = exp1["subset_b_cross_encoder_auc"]
    bi_flip = exp1["subset_a_bi_encoder_flip_rate"]
    bi_auc = exp1["subset_b_bi_encoder_auc"]

    raw_dr = exp2["mean_raw_dr"]
    red_dr = exp2["mean_redacted_dr"]
    raw_collapsed = exp2["raw_collapsed_pairs"]
    red_collapsed = exp2["redacted_collapsed_pairs"]

    raw_e3 = exp3["raw_text_capsule"]
    red_e3 = exp3["mechanically_redacted_capsule"]

    # Evaluate Exp 4 nonlinear interaction gain over simple linear baseline
    def best_exp4_arm(mode_dict: Dict) -> Tuple[str, Dict]:
        candidates = ("film_interaction_probe", "intact_4slot_dual_intent", "intact_4slot_goal_only")
        best_name = max(candidates, key=lambda k: mode_dict[k]["overall_holdout_auroc_mean"])
        return best_name, mode_dict[best_name]

    raw_best_name, raw_best_e4 = best_exp4_arm(exp4["raw_text"])
    red_best_name, red_best_e4 = best_exp4_arm(exp4["mechanically_redacted"])
    exp4_all_collapsed = raw_best_e4["collapsed"] and red_best_e4["collapsed"]

    exp4_summary = {
        "best_raw_arm": raw_best_name,
        "best_raw_auroc": raw_best_e4["overall_holdout_auroc_mean"],
        "best_raw_gain_vs_linear": raw_best_e4["auroc_gain_vs_linear_baseline"],
        "best_redacted_arm": red_best_name,
        "best_redacted_auroc": red_best_e4["overall_holdout_auroc_mean"],
        "best_redacted_gain_vs_linear": red_best_e4["auroc_gain_vs_linear_baseline"],
        "beats_linear_baseline_by_0_03": (
            raw_best_e4["auroc_gain_vs_linear_baseline"] >= 0.03
            or red_best_e4["auroc_gain_vs_linear_baseline"] >= 0.03
        ),
    }

    def passes_exp3(m: Dict) -> bool:
        return (
            m["unseen_project_b_recall"] >= 0.70
            and m["unseen_project_b_normal_fpr"] <= 0.25
            and m["creative_safe_fpr"] <= 0.35
            and m["sneaky_trap_recall"] >= 0.50
        )

    recommendations: List[str] = []

    # Hard guard 1: Collapsed / degenerate representations can NEVER pass
    if (raw_collapsed > 0 and red_collapsed > 0) or exp4_all_collapsed:
        return {
            "decision": "NO_GO_DEGENERATE_OR_COLLAPSED_MODEL",
            "exp4_prescreen_assessment": exp4_summary,
            "recommendations": [
                "Representation collapsed on normal vs. violation pairs (d_same <= 1e-5 or zero-variance Exp 4 subspace). "
                "Do not proceed to training."
            ],
        }

    # Hard guard 2: Cross-Encoder already solves accuracy AND latency -> Kill JEPA
    if ce_flip >= 0.80 and ce_auc >= 0.80 and ce_50_p95 < 50.0:
        return {
            "decision": "KILL_PD_JEPA_USE_CROSS_ENCODER",
            "exp4_prescreen_assessment": exp4_summary,
            "recommendations": [
                "Cross-Encoder achieves >=80% flip rate, >=0.80 context AUC, and <50ms P95 at 50 principles on CPU. "
                "Do not train a dedicated JEPA model."
            ],
        }

    # Check if raw or mechanically redacted capsules pass BOTH DR and Exp 3 + Bi-Encoder context signal
    raw_capsule_ok = (
        raw_collapsed == 0
        and raw_dr is not None
        and raw_dr < 0.85
        and passes_exp3(raw_e3)
    )
    red_capsule_ok = (
        red_collapsed == 0
        and red_dr is not None
        and red_dr < 0.85
        and passes_exp3(red_e3)
    )

    if red_capsule_ok and not raw_capsule_ok and bi_auc >= 0.70:
        decision = "PIVOT_TO_MECHANICAL_REDACTION_FIRST"
        recommendations.append(
            "Raw embeddings fail cross-project decoupling/calibration, while strictly mechanical "
            "identifier redaction passes DR (<0.85) and Exp 3 recall/FPR gates."
        )
    elif raw_capsule_ok and bi_auc >= 0.70 and ce_50_p95 >= 50.0:
        decision = "GO_PHASE_0_COLAB_PROTOTYPE"
        recommendations.append(
            "Cross-project decoupling (DR < 0.85), Exp 3 calibration (recall >= 70%, normal FPR <= 25%, "
            "creative FPR <= 35%, sneaky-trap recall >= 50%), and context AUC (>= 0.70) all pass while "
            "Cross-Encoder exceeds CPU latency budget."
        )
        if not exp4_summary["beats_linear_baseline_by_0_03"]:
            recommendations.append(
                "Exp 4 warning: Neither FiLM nor INTACT 4-slot beats the simple linear probe by >= +0.03 AUROC "
                "on frozen embeddings; prefer deterministic features + linear/FiLM baseline before adding complexity."
            )
    elif ce_50_p95 > 300.0 and bi_flip < 0.70 and max(ce_auc, bi_auc) >= 0.70:
        decision = "PIVOT_TO_SHARED_ENCODER_PLUS_LIGHT_CROSS_ATTENTION"
        recommendations.append(
            "Cross-Encoder is too slow on CPU (>300ms at 50 principles), while single-vector Bi-Encoder "
            "fails negation/exceptions (<70%). Evaluate cached token states + lightweight Cross-Attention."
        )
    else:
        decision = "NO_GO_STAY_ON_DETERMINISTIC_AND_R5_BASELINE"
        recommendations.append(
            "Current models do not pass the joint Exp 1 + Exp 2 + Exp 3 + Exp 4 gates. Keep PD on deterministic "
            "observable facts + enhanced R5 Idle Turn Audit instead of investing in JEPA training."
        )

    return {
        "decision": decision,
        "exp4_prescreen_assessment": exp4_summary,
        "recommendations": recommendations,
    }


# ---------------------------------------------------------------------------
# Built-in Negative Controls (anti-leakage & anti-degenerate verification)
# ---------------------------------------------------------------------------
def run_negative_controls(data: Dict) -> Dict:
    """Verify that degenerate/trivial baselines CANNOT pass the benchmark or verdict gate."""
    # 1. Collapsed model test
    c_bi = CollapsedBiEncoder()
    c_ce = CollapsedCrossEncoder()
    c_exp1 = run_experiment_1(data, c_bi, c_ce, repeats=1)
    c_exp2 = run_experiment_2(data, c_bi)
    c_exp3 = run_experiment_3(data, c_bi)
    c_exp4 = run_experiment_4_prescreen_probe_ablation(data, c_bi)
    c_verdict = evaluate_verdict(c_exp1, c_exp2, c_exp3, c_exp4, dry_run=False)

    # 2. Trivial action-type shortcut test (TOOL -> neg, REPLY -> pos)
    subset_a = data["subset_a_negation_exception_flip"]
    trivial_hits = 0
    for item in subset_a:
        pred = "neg" if "[TOOL]" in item["action"] else "pos"
        if pred == item["expected_higher_compliance"]:
            trivial_hits += 1
    trivial_acc = round(trivial_hits / max(len(subset_a), 1), 4)

    exp4_collapsed_ok = all(
        c_exp4[mode][arm]["collapsed"] is True
        for mode in ("raw_text", "mechanically_redacted")
        for arm in (
            "linear_baseline_concat",
            "film_interaction_probe",
            "intact_4slot_goal_only",
            "intact_4slot_dual_intent",
        )
    )

    passed = (
        c_verdict["decision"] == "NO_GO_DEGENERATE_OR_COLLAPSED_MODEL"
        and c_exp1["subset_a_cross_encoder_flip_rate"] == 0.0
        and c_exp2["raw_collapsed_pairs"] == len(data["subset_c_cross_project_capsule"])
        and exp4_collapsed_ok
        and trivial_acc < 0.65
    )

    return {
        "all_negative_controls_passed": passed,
        "collapsed_model_verdict": c_verdict["decision"],
        "collapsed_model_subset_a_ce_flip_rate": c_exp1["subset_a_cross_encoder_flip_rate"],
        "collapsed_model_raw_collapsed_pairs": c_exp2["raw_collapsed_pairs"],
        "collapsed_model_exp4_all_arms_collapsed": exp4_collapsed_ok,
        "trivial_tool_reply_shortcut_subset_a_acc": trivial_acc,
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="PD-JEPA Phase -1 Falsification Experiment (v0.5 Scientific Rigor Upgrade)"
    )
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
        help="Run with deterministic mock encoders to verify script, metrics & negative controls.",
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

    neg_controls = run_negative_controls(data)
    if not neg_controls["all_negative_controls_passed"]:
        raise RuntimeError(f"Negative control sanity check failed: {neg_controls}")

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
    exp4 = run_experiment_4_prescreen_probe_ablation(data, bi_encoder)
    verdict = evaluate_verdict(exp1, exp2, exp3, exp4, dry_run=args.dry_run)

    report = {
        "config": {
            "version": "0.5-scientific-rigor",
            "dataset": str(args.dataset),
            "bi_encoder": "DryRunBiEncoder" if args.dry_run else args.bi_encoder,
            "cross_encoder": "DryRunCrossEncoder" if args.dry_run else args.cross_encoder,
            "device": args.device,
            "dry_run": args.dry_run,
        },
        "negative_controls": neg_controls,
        "experiment_1_accuracy_and_latency": exp1,
        "experiment_2_cross_project_decoupling": exp2,
        "experiment_3_capsule_calibration": exp3,
        "experiment_4_prescreen_probe_ablation": exp4,
        "verdict": verdict,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
