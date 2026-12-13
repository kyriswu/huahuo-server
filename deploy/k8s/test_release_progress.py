import unittest

from release_progress import REPO_ID, READY, WORKFLOW, WORKFLOW_ID, consume, resolve_run

SHA = "a" * 40
RUN = {"id": 1234, "run_attempt": 2, "workflow_id": WORKFLOW_ID, "path": WORKFLOW,
       "head_branch": "main", "event": "workflow_dispatch", "status": "in_progress",
       "repository": {"id": REPO_ID}, "head_repository": {"id": REPO_ID}, "head_sha": "b" * 40}


class ReleaseProgressTest(unittest.TestCase):
    def test_only_the_matching_approved_attempt_can_update_the_card(self):
        steps = [{"name": name, "conclusion": "success", "status": "completed"} for name in (
            f"发布候选 · {SHA}", READY, "Verify trusted main control revision")]
        steps.append({"name": "执行部署并核对测试 K8S 集群回执", "status": "in_progress"})
        assignment = {"total_count": 1, "jobs": [{"steps": steps, "status": "in_progress"}]}

        def read(path):
            if "branch=main" in path:
                return {"total_count": 1, "workflow_runs": [RUN]}
            self.assertEqual(path, "/actions/runs/1234/attempts/2/jobs?per_page=50")
            return assignment

        self.assertEqual(resolve_run(SHA, read), RUN)
        self.assertIsNone(resolve_run("f" * 40, read))
        steps[1]["conclusion"] = "skipped"
        self.assertIsNone(resolve_run(SHA, read))

    def test_rollout_changes_one_card_and_waits_for_public_acceptance(self):
        batches = iter([
            ["configuration\n", "services worker api\n"],
            ["migration\n"],
            ["verification\n", "changing worker\n", "pods worker 0 1 1\n"],
            ["pods worker 1 1 1\n"],
            ["checked worker\n", "changing api\n"],
            ["checked api\n", "receipt\n"],
            ["verified\n", "end\n"],
        ])

        class BatchStream:
            def __iter__(self):
                return iter(next(batches))

        messages = []
        consume(BatchStream(), RUN, SHA, messages.append, clock=lambda: 100, pause=lambda _: None)
        self.assertEqual({(m["runId"], m["attempt"]) for m in messages}, {(1234, 2)})
        self.assertEqual([m["progress"]["sequence"] for m in messages], list(range(100000, 100007)))
        self.assertTrue(all(m["progress"]["final"] is False and m["progress"]["percent"] < 100 for m in messages))
        self.assertIn("旧 Pod 待退出 1", str(messages[3]["card"]))
        self.assertIn("等待公网验收", str(messages[-1]["card"]))
        self.assertIn("✅ 部署到测试 K8S", str(messages[-1]["card"]))
