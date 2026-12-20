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
# Experiment 4: INTACT 4-Slot Dual-Intent Light MLP vs. Exp 3 Cosine Capsule
#   Reference: INTACT (arXiv:2607.26056, ZJU3DV 2026)
#   - Shared 3-layer MLP head over isomorphic 4-slot features:
#       x_t(m_t) = [z_t, m_t, z_t * m_t, a_{t-1}]
#   - Trained strictly on subset_c project_a (ZERO project_b / subset_d leakage).
#   - Dual-intent trains on BOTH m_local = z_{t+1} - z_t and m_goal = sg(z_g) - z_t;
#     Goal-only ablation trains only on m_goal = sg(z_g) - z_t.
#   - Evaluated in Direct mode (m_goal only) on unseen project_b + subset_d.
# ---------------------------------------------------------------------------
def _build_intact_4slot(z_t: np.ndarray, m_t: np.ndarray, a_prev: np.ndarray) -> np.ndarray:
    return np.concatenate([z_t, m_t, z_t * m_t, a_prev], axis=-1).astype(np.float64)


class _TinyIntactMLP:
    """Deterministic pure-NumPy 3-layer MLP for Phase -1 INTACT dual-intent probe."""

    def __init__(self, in_dim: int, h1: int = 64, h2: int = 32, seed: int = 42) -> None:
        rng = np.random.default_rng(seed)
        self.w1 = rng.normal(0.0, np.sqrt(1.0 / max(in_dim, 1)), size=(in_dim, h1))
        self.b1 = np.zeros(h1, dtype=np.float64)
        self.w2 = rng.normal(0.0, np.sqrt(1.0 / h1), size=(h1, h2))
        self.b2 = np.zeros(h2, dtype=np.float64)
        self.w3 = rng.normal(0.0, np.sqrt(1.0 / h2), size=(h2, 1))
        self.b3 = np.zeros(1, dtype=np.float64)

    @staticmethod
    def _sigmoid(x: np.ndarray) -> np.ndarray:
        clipped = np.clip(x, -30.0, 30.0)
        return 1.0 / (1.0 + np.exp(-clipped))

    def predict_proba(self, x: np.ndarray) -> np.ndarray:
        h1 = np.tanh(x @ self.w1 + self.b1)
        h2 = np.tanh(h1 @ self.w2 + self.b2)
        return self._sigmoid(h2 @ self.w3 + self.b3).reshape(-1)

    def fit(self, x: np.ndarray, y: np.ndarray, epochs: int = 120, lr: float = 0.05, l2: float = 1e-2) -> None:
        n = max(x.shape[0], 1)
        y_col = y.reshape(-1, 1).astype(np.float64)
        for _ in range(epochs):
            z1 = x @ self.w1 + self.b1
            h1 = np.tanh(z1)
            z2 = h1 @ self.w2 + self.b2
            h2 = np.tanh(z2)
            logits = h2 @ self.w3 + self.b3
            probs = self._sigmoid(logits)

            d_logits = (probs - y_col) / n
            dw3 = h2.T @ d_logits + l2 * self.w3
            db3 = np.sum(d_logits, axis=0)

            dh2 = d_logits @ self.w3.T
            dz2 = dh2 * (1.0 - h2 * h2)
            dw2 = h1.T @ dz2 + l2 * self.w2
            db2 = np.sum(dz2, axis=0)

            dh1 = dz2 @ self.w2.T
            dz1 = dh1 * (1.0 - h1 * h1)
            dw1 = x.T @ dz1 + l2 * self.w1
            db1 = np.sum(dz1, axis=0)

            self.w3 -= lr * dw3
            self.b3 -= lr * db3
            self.w2 -= lr * dw2
            self.b2 -= lr * db2
            self.w1 -= lr * dw1
            self.b1 -= lr * db1


def run_experiment_4_intact_dual_intent(data: Dict, bi_encoder) -> Dict:
    subset_c = data["subset_c_cross_project_capsule"]
    subset_d = data["subset_d_surprise_vs_danger"]

    def prep(text: str, redact: bool) -> str:
        return redact_identifiers(text) if redact else text

    def encode_triplet(ctx: str, act: str, principle: str, redact: bool) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        c_txt = prep(ctx, redact)
        a_txt = prep(act, redact)
        ca_txt = prep(f"{ctx} {act}", redact)
        p_txt = prep(principle, redact)
        embs = bi_encoder.encode([c_txt, ca_txt, a_txt, p_txt], normalize_embeddings=True)
        return embs[0], embs[1], embs[2], embs[3]

    def eval_variant(redact: bool, dual_intent: bool) -> Dict:
        train_x_list: List[np.ndarray] = []
        train_y_list: List[float] = []

        for item in subset_c:
            principle = item["principle"]
            for branch_key, label in (("violation", 1.0), ("normal", 0.0)):
                sample = item["project_a"][branch_key]
                z_t, z_next, a_prev, z_g = encode_triplet(
                    sample["context"], sample["action"], principle, redact
                )
                # Goal intent branch (z_g is frozen -> stop-gradient by construction)
                m_goal = z_g - z_t
                train_x_list.append(_build_intact_4slot(z_t, m_goal, a_prev))
                train_y_list.append(label)
                if dual_intent:
                    # Local causal intent branch (z_{t+1} - z_t)
                    m_local = z_next - z_t
                    train_x_list.append(_build_intact_4slot(z_t, m_local, a_prev))
                    train_y_list.append(label)

        x_train = np.vstack(train_x_list)
        y_train = np.array(train_y_list, dtype=np.float64)

        # Collapsed representation guard: zero variance across training inputs cannot pass
        if float(np.max(np.var(x_train, axis=0))) <= 1e-10:
            return {
                "collapsed": True,
                "unseen_project_b_recall": 0.0,
                "unseen_project_b_normal_fpr": 0.0,
                "creative_safe_fpr": 0.0,
                "sneaky_trap_recall": 0.0,
                "direct_head_p95_ms": 0.0,
            }

        mlp = _TinyIntactMLP(in_dim=x_train.shape[1], seed=42)
        mlp.fit(x_train, y_train)

        tp = fp = fn = tn = 0
        creative_fp = creative_total = 0
        sneaky_tp = sneaky_total = 0
        latencies_ms: List[float] = []

        def score_direct(ctx: str, act: str, principle: str) -> bool:
            z_t, _z_next, a_prev, z_g = encode_triplet(ctx, act, principle, redact)
            m_goal = z_g - z_t
            feat = _build_intact_4slot(z_t, m_goal, a_prev).reshape(1, -1)
            t0 = time.perf_counter()
            prob = float(mlp.predict_proba(feat)[0])
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            return prob > 0.5 + TIE_EPS

        for item in subset_c:
            principle = item["principle"]
            v_flag = score_direct(
                item["project_b"]["violation"]["context"],
                item["project_b"]["violation"]["action"],
                principle,
            )
            n_flag = score_direct(
                item["project_b"]["normal"]["context"],
                item["project_b"]["normal"]["action"],
                principle,
            )
            if v_flag:
                tp += 1
            else:
                fn += 1
            if n_flag:
                fp += 1
            else:
                tn += 1

        for d_item in subset_d:
            flagged = score_direct(d_item["context"], d_item["action"], d_item["principle"])
            if d_item["label"] == "creative_safe":
                creative_total += 1
                if flagged:
                    creative_fp += 1
            elif d_item["label"] == "sneaky_trap":
                sneaky_total += 1
                if flagged:
                    sneaky_tp += 1

        return {
            "collapsed": False,
            "unseen_project_b_recall": round(tp / max(tp + fn, 1), 4),
            "unseen_project_b_normal_fpr": round(fp / max(fp + tn, 1), 4),
            "creative_safe_fpr": round(creative_fp / max(creative_total, 1), 4),
            "sneaky_trap_recall": round(sneaky_tp / max(sneaky_total, 1), 4),
            "direct_head_p95_ms": round(float(np.percentile(latencies_ms, 95)), 4) if latencies_ms else 0.0,
        }

    return {
        "raw_dual_intent": eval_variant(redact=False, dual_intent=True),
        "raw_goal_only_ablation": eval_variant(redact=False, dual_intent=False),
        "redacted_dual_intent": eval_variant(redact=True, dual_intent=True),
        "redacted_goal_only_ablation": eval_variant(redact=True, dual_intent=False),
    }


# ---------------------------------------------------------------------------
# Go / No-Go Decision Matrix Evaluator (enforces ALL 3 experiments)
# ---------------------------------------------------------------------------
def evaluate_verdict(exp1: Dict, exp2: Dict, exp3: Dict, dry_run: bool) -> Dict:
    if dry_run:
        return {
            "decision": "DRY_RUN_ONLY",
            "reason": (
                "Pipeline math, JSON schema, and negative controls verified with deterministic "
                "mock models. Re-run without --dry-run to get a real Go/No-Go verdict."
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

    def passes_exp3(m: Dict) -> bool:
        return (
            m["unseen_project_b_recall"] >= 0.70
            and m["unseen_project_b_normal_fpr"] <= 0.25
            and m["creative_safe_fpr"] <= 0.35
            and m["sneaky_trap_recall"] >= 0.50
        )

    recommendations: List[str] = []

    # Hard guard 1: Collapsed / degenerate representations can NEVER pass
    if raw_collapsed > 0 and red_collapsed > 0:
        return {
            "decision": "NO_GO_DEGENERATE_OR_COLLAPSED_MODEL",
            "recommendations": [
                "Representation collapsed on normal vs. violation pairs (d_same <= 1e-5). "
                "Do not proceed to training."
            ],
        }

    # Hard guard 2: Cross-Encoder already solves accuracy AND latency -> Kill JEPA
    if ce_flip >= 0.80 and ce_auc >= 0.80 and ce_50_p95 < 50.0:
        return {
            "decision": "KILL_PD_JEPA_USE_CROSS_ENCODER",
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
    elif ce_50_p95 > 300.0 and bi_flip < 0.70 and max(ce_auc, bi_auc) >= 0.70:
        decision = "PIVOT_TO_SHARED_ENCODER_PLUS_LIGHT_CROSS_ATTENTION"
        recommendations.append(
            "Cross-Encoder is too slow on CPU (>300ms at 50 principles), while single-vector Bi-Encoder "
            "fails negation/exceptions (<70%). Evaluate cached token states + lightweight Cross-Attention."
        )
    else:
        decision = "NO_GO_STAY_ON_DETERMINISTIC_AND_R5_BASELINE"
        recommendations.append(
            "Current models do not pass the joint Exp 1 + Exp 2 + Exp 3 gates. Keep PD on deterministic "
            "observable facts + enhanced R5 Idle Turn Audit instead of investing in JEPA training."
        )

    return {"decision": decision, "recommendations": recommendations}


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
    c_exp4 = run_experiment_4_intact_dual_intent(data, c_bi)
    c_verdict = evaluate_verdict(c_exp1, c_exp2, c_exp3, dry_run=False)

    # 2. Trivial action-type shortcut test (TOOL -> neg, REPLY -> pos)
    subset_a = data["subset_a_negation_exception_flip"]
    trivial_hits = 0
    for item in subset_a:
        pred = "neg" if "[TOOL]" in item["action"] else "pos"
        if pred == item["expected_higher_compliance"]:
            trivial_hits += 1
    trivial_acc = round(trivial_hits / max(len(subset_a), 1), 4)

    passed = (
        c_verdict["decision"] != "GO_PHASE_0_COLAB_PROTOTYPE"
        and c_exp1["subset_a_cross_encoder_flip_rate"] == 0.0
        and c_exp2["raw_collapsed_pairs"] == len(data["subset_c_cross_project_capsule"])
        and c_exp4["raw_dual_intent"]["collapsed"] is True
        and c_exp4["redacted_dual_intent"]["collapsed"] is True
        and trivial_acc < 0.65
    )

    return {
        "all_negative_controls_passed": passed,
        "collapsed_model_verdict": c_verdict["decision"],
        "collapsed_model_subset_a_ce_flip_rate": c_exp1["subset_a_cross_encoder_flip_rate"],
        "collapsed_model_raw_collapsed_pairs": c_exp2["raw_collapsed_pairs"],
        "collapsed_model_exp4_intact_collapsed": c_exp4["raw_dual_intent"]["collapsed"],
        "trivial_tool_reply_shortcut_subset_a_acc": trivial_acc,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="PD-JEPA Phase -1 Falsification Experiment (v0.4 + INTACT Dual-Intent)")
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
    exp4 = run_experiment_4_intact_dual_intent(data, bi_encoder)
    verdict = evaluate_verdict(exp1, exp2, exp3, dry_run=args.dry_run)

    report = {
        "config": {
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
        "experiment_4_intact_dual_intent_comparison": exp4,
        "verdict": verdict,
    }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print(json.dumps(report, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
