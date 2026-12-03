"""Regression checks for evidence-weighted scores and verified retirement decisions."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from quality_consolidation import compatible_metadata
from quality_prune import owned_target, selected
from quality_scores import DIRECT_BUDGET, score


TOOL = {"documentation_score": 3, "origin": "skill"}


def task(scenario, success, *, attributed=False, workspace=None):
    return {"case": scenario, "correct": success, "operated": True, "locator": success, "readback": success,
            "budget": DIRECT_BUDGET, "calls": 2, "replyKB": 3, "elapsedMs": 20,
            "attributedFailure": attributed, "independent": workspace or scenario}


class ScoringTest(unittest.TestCase):
    def test_declared_alias_can_differ_only_in_import_provenance(self):
        primary = {"key": "skills:primary", "notice": "Primary editorial path", "alias_target": None,
                   "header": {"source": "upstream", "license": "MIT", "risk": "safe", "allowed-tools": ["Read"]}}
        alias = {"alias_target": primary["key"], "header": {"source": "community", "risk": "safe", "allowed-tools": ["Read"]}}
        self.assertTrue(compatible_metadata(alias, primary))
        self.assertFalse(compatible_metadata({**alias, "alias_target": "skills:unknown"}, primary))
        self.assertFalse(compatible_metadata({**alias, "header": {**alias["header"], "license": "different"}}, primary))
        self.assertFalse(compatible_metadata({**alias, "header": {**alias["header"], "allowed-tools": ["Write"]}}, primary))

    def test_skill_loading_and_unknown_task_evidence_leave_a_range(self):
        result = score(TOOL, [("historical", {"case": "skill.load-document", "entry_complete": True, "pages": 5})])
        self.assertEqual((result["lower"], result["upper"], result["coverage"]), (5, 100, 5))
        self.assertIsNone(result["final"])
        self.assertEqual(result["removal"], "pending_evidence")

    def test_confirmed_failure_requires_two_independent_workspaces(self):
        a = task("a", False, attributed=True, workspace="first")
        b = task("b", False, attributed=True, workspace="second")
        self.assertEqual(score(TOOL, [("local", a), ("local", b)])["removal"], "eligible")
        b["independent"] = a["independent"]
        self.assertEqual(score(TOOL, [("local", a), ("local", b)])["removal"], "pending_reproduction")

    def test_the_same_case_does_not_fill_both_correctness_slots(self):
        row = task("same-case", True)
        result = score(TOOL, [("old", row), ("fresh", dict(row, independent="second"))])
        self.assertEqual(result["dimensions"]["correctness"]["verified_weight"], 25)
        self.assertEqual(result["dimensions"]["repeat_operation"]["points"], 7.5)

    def test_utility_accepts_only_verified_pairs(self):
        good = dict(task("p", True), verified=True, attempted=True, arm="enabled")
        off = dict(task("p", True), verified=True, attempted=False, arm="disabled")
        evidence = [("luna", good), ("luna", off), ("luna", dict(good, case="q", verified=False))]
        result = score(TOOL, evidence)
        self.assertEqual(result["paired_cases"], 1)
        self.assertEqual(result["dimensions"]["paired_utility"]["points"], 2.5)
        self.assertEqual(result["dimensions"]["paired_utility"]["verified_weight"], 5)

    def test_efficiency_budgets_and_unrounded_scores(self):
        a = dict(task("a", True), calls=10)
        b = dict(task("b", True), calls=10)
        result = score(TOOL, [("local", a), ("local", b)])
        self.assertEqual(result["dimensions"]["call_efficiency"]["points"], 2)
        self.assertIsNone(result["final"])


class RetirementTest(unittest.TestCase):
    def test_versions_and_retained_prerequisites_are_checked(self):
        records = [{"tool_key": key, "tool_version": "one", "upper_score": 49} for key in ("a", "b", "c")]
        inventory = {key: {"version": version, "origin": "mcp"}
                     for key, version in (("a", "one"), ("b", "one"), ("c", "new"), ("available", "one"))}
        decisions = selected(records, inventory, {"available": ["b"], "b": ["a"]}, {})
        self.assertEqual(decisions["a"]["state"], "protected_dependency")
        self.assertEqual(decisions["b"]["state"], "protected_dependency")
        self.assertEqual(decisions["c"]["state"], "version_changed")
        self.assertEqual(selected(records[:1], {}, {}, {"a": {"toolVersion": "new"}})["a"]["state"], "version_changed")

    def test_file_ownership_requires_a_single_unshared_managed_file(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve(strict=True)
            managed = root / "managed"
            managed.mkdir()
            file = managed / "guide.md"
            file.write_bytes(b"fixed")
            digest = sha256(b"fixed").hexdigest()
            self.assertEqual(owned_target("guide.md", digest, root, set(), 1), file)
            self.assertIsNone(owned_target("guide.md", digest, root, {managed}, 1))
            self.assertIsNone(owned_target("guide.md", digest, root, set(), 2))
            self.assertIsNone(owned_target("../guide.md", digest, root, set(), 1))
            self.assertIsNone(owned_target("guide.md", "0" * 64, root, set(), 1))


if __name__ == "__main__":
    unittest.main()
