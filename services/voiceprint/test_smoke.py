"""Opt-in HTTP smoke with a real model and consented example recordings.

Set VOICEPRINT_MODEL_PATH plus VOICEPRINT_SMOKE_ENROLL, VOICEPRINT_SMOKE_SAME,
and VOICEPRINT_SMOKE_OTHER. Use a 10–30 s enrollment clip, a different
utterance by the same person, and a recording by a different person.
"""

import json
import math
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from app import create_app


FIXTURES = ("VOICEPRINT_SMOKE_ENROLL", "VOICEPRINT_SMOKE_SAME", "VOICEPRINT_SMOKE_OTHER")


@unittest.skipUnless(all(os.getenv(key) for key in FIXTURES), "real audio fixtures not configured")
class RealModelSmoke(unittest.IsolatedAsyncioTestCase):
    async def test_enrollment_and_open_set_decision(self):
        enroll, same, other = (Path(os.environ[key]) for key in FIXTURES)
        token = "local-smoke"
        with patch.dict(os.environ, VOICEPRINT_API_TOKEN=token):
            app = create_app()
            async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://voiceprint",
                headers={"Authorization": "Bearer " + token},
            ) as client:
                enrolled = await client.post("/v1/embeddings", files={"audio": (enroll.name, enroll.read_bytes())})
                self.assertEqual(enrolled.status_code, 200, enrolled.text[:200])
                result = enrolled.json()
                self.assertEqual(len(result["vector"]), 192)
                self.assertAlmostEqual(math.hypot(*result["vector"]), 1, places=4)
                template = {"personId": "fixture-speaker", "modelId": result["modelId"], "vector": result["vector"]}
                # This policy exercises the fixture pair, not a production calibration.
                options = {"candidates": [template], "threshold": 0.5, "margin": 0.05}
                for clip, expected in ((same, "matched"), (other, "unknown")):
                    with self.subTest(clip=clip.name):
                        matched = await client.post("/v1/recognitions", files={"audio": (clip.name, clip.read_bytes())},
                                                    data={"options": json.dumps(options)})
                        self.assertEqual(matched.status_code, 200, matched.text[:200])
                        decision = matched.json()
                        self.assertEqual(decision["status"], expected, decision)
                        self.assertEqual(decision["personId"], "fixture-speaker" if expected == "matched" else None)


if __name__ == "__main__":
    unittest.main()
