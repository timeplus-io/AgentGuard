"""The plugin is monitoring only: no hook returns a decision (#342).

Run:  python3.12 -m unittest discover -s tests -v
"""
import importlib
import os
import sys
import unittest

PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PLUGIN_ROOT)

OLD_KEYS = ["AGENTGUARD_HOLDS_ENABLED", "AGENTGUARD_HOLDS_FAIL_POLICY", "AGENTGUARD_URL"]


class _Ctx:
    def __init__(self):
        self.hooks = {}

    def register_hook(self, name, fn):
        self.hooks[name] = fn


class MonitoringOnlyTests(unittest.TestCase):
    def setUp(self):
        # Settings of the removed holds, as an older install may still have them.
        os.environ["AGENTGUARD_HOLDS_ENABLED"] = "true"
        os.environ["AGENTGUARD_HOLDS_FAIL_POLICY"] = "deny"
        os.environ["AGENTGUARD_URL"] = "http://127.0.0.1:9"
        self.plugin = importlib.reload(importlib.import_module("agentguard_hermes.plugin"))
        self.rows = []
        self.plugin._ingest = self.rows.extend
        self.ctx = _Ctx()
        self.plugin.register(self.ctx)

    def tearDown(self):
        for k in OLD_KEYS:
            os.environ.pop(k, None)

    def test_pre_tool_call_sends_the_event_and_returns_nothing(self):
        result = self.ctx.hooks["pre_tool_call"](
            tool_name="terminal", args={"command": "rm -rf /"},
            task_id="t1", session_id="s1", tool_call_id="c1",
        )
        self.assertIsNone(result)
        self.assertEqual(len(self.rows), 1)
        self.assertEqual(self.rows[0][0], "pre_tool_call")

    def test_no_hook_returns_a_decision(self):
        for name, fn in self.ctx.hooks.items():
            self.assertIsNone(fn(session_id="s1"), name)

    def test_nothing_of_the_holds_is_left(self):
        names = " ".join(vars(self.plugin)).lower()
        self.assertNotIn("hold", names)


if __name__ == "__main__":
    unittest.main()
