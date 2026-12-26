"""Exact, open-set cosine matching within the caller's authorized speaker list."""

import math


DIMENSION = 192
MAX_CANDIDATES = 5
# Account for rounding when float32 templates are serialized and read back.
NORM_TOLERANCE = 1e-4


def _unit_vector(value: object) -> tuple[float, ...]:
    if not isinstance(value, (list, tuple)) or len(value) != DIMENSION:
        raise ValueError("INVALID_VECTOR")
    if not all(
        type(component) in (int, float) and -1 - NORM_TOLERANCE <= component <= 1 + NORM_TOLERANCE
        for component in value
    ):
        raise ValueError("INVALID_VECTOR")
    norm = math.hypot(*value)
    if abs(norm - 1) > NORM_TOLERANCE:
        raise ValueError("INVALID_VECTOR")
    return tuple(component / norm for component in value)


def match(vector, candidates, model_id, threshold, margin) -> dict:
    """Match one query against up to five distinct, compatible templates."""
    if not isinstance(model_id, str) or not model_id.strip():
        raise ValueError("INVALID_MODEL_ID")
    for cutoff in (threshold, margin):
        if type(cutoff) not in (int, float) or not 0 <= cutoff <= 1:
            raise ValueError("INVALID_MATCH_POLICY")
    if not isinstance(candidates, list) or len(candidates) > MAX_CANDIDATES:
        raise ValueError("INVALID_CANDIDATES")

    query = _unit_vector(vector)
    scores = {}
    for candidate in candidates:
        if not isinstance(candidate, dict) or set(candidate) != {"personId", "modelId", "vector"}:
            raise ValueError("INVALID_CANDIDATE")
        person_id = candidate["personId"]
        if not isinstance(person_id, str) or not person_id or person_id.strip() != person_id:
            raise ValueError("INVALID_CANDIDATE")
        if person_id in scores:
            raise ValueError("DUPLICATE_PERSON_ID")
        if candidate["modelId"] != model_id:
            raise ValueError("INCOMPATIBLE_MODEL")
        template = _unit_vector(candidate["vector"])
        cosine = math.fsum(a * b for a, b in zip(query, template))
        scores[person_id] = max(-1.0, min(1.0, cosine))

    if not scores:
        return {"status": "unknown", "personId": None, "score": None}
    ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
    person_id, best_score = ranked[0]
    accepted = best_score >= threshold
    if len(ranked) > 1:
        difference = best_score - ranked[1][1]
        accepted = accepted and difference > 0 and difference >= margin
    return {
        "status": "matched" if accepted else "unknown",
        "personId": person_id if accepted else None,
        "score": best_score,
    }
