import math
import unittest

from matching import DIMENSION, match


MODEL_ID = "example-model-v1"


def vector(x=1.0, y=0.0):
    return [x, y] + [0.0] * (DIMENSION - 2)


def person(person_id, cosine=1.0):
    return {
        "personId": person_id,
        "modelId": MODEL_ID,
        "vector": vector(cosine, math.sqrt(1 - cosine ** 2)),
    }


class MatchingTests(unittest.TestCase):
    def test_empty_list_and_single_candidate(self):
        self.assertEqual(match(vector(), [], MODEL_ID, 0.8, 0.5),
                         {"status": "unknown", "personId": None, "score": None})
        self.assertEqual(match(vector(), [person("me", -1)], MODEL_ID, 0.8, 0.5),
                         {"status": "unknown", "personId": None, "score": -1.0})
        self.assertEqual(match(vector(), [person("me")], MODEL_ID, 1, 0.5),
                         {"status": "matched", "personId": "me", "score": 1.0})

    def test_ranking_margin_and_ties(self):
        candidates = [person("other", 0.75), person("me", 1)]
        self.assertEqual(match(vector(), candidates, MODEL_ID, 0.8, 0.25)["personId"], "me")
        rejected = match(vector(), candidates, MODEL_ID, 0.8, 0.3)
        self.assertEqual(rejected, {"status": "unknown", "personId": None, "score": 1.0})
        tie = [person("a"), person("b")]
        for candidate_order in (tie, tie[::-1]):
            self.assertIsNone(match(vector(), candidate_order, MODEL_ID, 0.8, 0)["personId"])

    def test_rounding_is_corrected_but_corrupt_vectors_are_rejected(self):
        template = person("me")
        template["vector"] = vector(0.99999)
        self.assertEqual(match(vector(0.99999), [template], MODEL_ID, 1, 0)["score"], 1.0)
        for invalid in (vector(0), vector(1.01), vector(True), vector(float("nan")),
                        vector(float("inf")), vector(10 ** 1000), vector("1"), [1], None):
            with self.subTest(value=repr(invalid)[:30]):
                with self.assertRaisesRegex(ValueError, "^INVALID_VECTOR$"):
                    match(invalid, [], MODEL_ID, 0.8, 0.1)
                with self.assertRaisesRegex(ValueError, "^INVALID_VECTOR$"):
                    match(vector(), [{**person("bad"), "vector": invalid}], MODEL_ID, 0.8, 0.1)

    def test_incompatible_models_and_ambiguous_candidate_ids(self):
        cases = [
            ([person("a"), person("a")], "DUPLICATE_PERSON_ID"),
            ([{**person("a"), "modelId": "older-model"}], "INCOMPATIBLE_MODEL"),
            ([person("  ")], "INVALID_CANDIDATE"),
            ([{"personId": "a"}], "INVALID_CANDIDATE"),
            ([person(str(i)) for i in range(6)], "INVALID_CANDIDATES"),
        ]
        for candidates, code in cases:
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, f"^{code}$"):
                match(vector(), candidates, MODEL_ID, 0.8, 0.1)

    def test_invalid_policies(self):
        for invalid in (True, -0.1, 1.1, "0.5", float("nan"), float("inf"), None):
            for threshold, margin in ((invalid, 0.1), (0.8, invalid)):
                with self.subTest(threshold=threshold, margin=margin):
                    with self.assertRaisesRegex(ValueError, "^INVALID_MATCH_POLICY$"):
                        match(vector(), [], MODEL_ID, threshold, margin)


if __name__ == "__main__":
    unittest.main()
