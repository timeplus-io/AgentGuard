"""Unit tests for reading a model response from a Codex rollout file.

Run:  python3.12 -m unittest discover -s tests -v
"""

import json
import os
import sys
import tempfile
import unittest

PLUGIN_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PLUGIN_ROOT)

from agentguard_codex.transcript import (  # noqa: E402
    ContentConfig,
    ModelResponse,
    find_response,
    read_response,
)

USAGE_1 = {"input_tokens": 100, "cached_input_tokens": 40, "output_tokens": 38, "total_tokens": 138}
USAGE_2 = {"input_tokens": 180, "cached_input_tokens": 100, "output_tokens": 12, "total_tokens": 192}


def line(kind: str, payload: dict) -> dict:
    return {"timestamp": "2026-11-30T18:21:50.000Z", "type": kind, "payload": payload}


def message(text: str, *, role: str = "assistant", phase: str | None = None) -> dict:
    block = "output_text" if role == "assistant" else "input_text"
    payload = {"type": "message", "role": role, "content": [{"type": block, "text": text}]}
    if phase:
        payload["phase"] = phase
    return line("response_item", payload)


def usage(turn_id: str, counts: dict, response_id: str | None = None) -> dict:
    payload = {"turn_id": turn_id, "usage": counts}
    if response_id:
        payload["response_id"] = response_id
    return line("token_usage_record", payload)


def turn(turn_id: str = "t1") -> list[dict]:
    """One turn: a commentary line with a tool call, then the final answer."""
    return [
        line("event_msg", {"type": "task_started", "turn_id": turn_id}),
        line("turn_context", {"turn_id": turn_id, "effort": "medium", "summary": "auto"}),
        message("run echo", role="user"),
        message("I'll run the command now.", phase="commentary"),
        line(
            "response_item",
            {"type": "custom_tool_call", "call_id": "call_1", "name": "exec", "input": "echo 1"},
        ),
        usage(turn_id, USAGE_1, "resp_1"),
        line("response_item", {"type": "custom_tool_call_output", "call_id": "call_1", "output": "1"}),
        line("response_item", {"type": "reasoning", "summary": [], "encrypted_content": "xxxx"}),
        message("The command printed 1.", phase="final_answer"),
        usage(turn_id, USAGE_2, "resp_2"),
        line("event_msg", {"type": "task_complete", "turn_id": turn_id}),
    ]


#: Where a live ``PostModelRequest`` hook sees the file: Codex writes the
#: ``token_usage_record`` of a request after the hook has returned (#335).
BEFORE_FIRST_USAGE = 5
BEFORE_SECOND_USAGE = 9


class FindResponseTests(unittest.TestCase):
    def test_request_with_a_tool_call(self) -> None:
        found = find_response(turn(), "t1", USAGE_1)

        self.assertEqual(found.text, "I'll run the command now.")
        self.assertEqual(found.tool_calls, [{"id": "call_1", "name": "exec"}])
        self.assertEqual(found.phase, "commentary")
        self.assertEqual((found.effort, found.summary), ("medium", "auto"))

    def test_final_answer_has_no_tool_calls_and_no_earlier_text(self) -> None:
        found = find_response(turn(), "t1", USAGE_2)

        # Neither the user's prompt nor the tool output is part of the response.
        self.assertEqual(found.text, "The command printed 1.")
        self.assertEqual(found.tool_calls, [])
        self.assertEqual(found.phase, "final_answer")

    def test_text_blocks_and_messages_are_joined(self) -> None:
        records = [message("one"), message("two"), usage("t1", USAGE_1)]

        self.assertEqual(find_response(records, "t1", USAGE_1).text, "one\ntwo")

    def test_function_call_without_a_name_uses_its_type(self) -> None:
        records = [
            line("response_item", {"type": "local_shell_call", "call_id": "call_9"}),
            line("response_item", {"type": "web_search_call", "id": "ws_1"}),  # no call id
            usage("t1", USAGE_1),
        ]

        self.assertEqual(
            find_response(records, "t1", USAGE_1).tool_calls,
            [{"id": "call_9", "name": "local_shell_call"}],
        )

    def test_no_match_on_other_counts_or_another_turn(self) -> None:
        self.assertIsNone(find_response(turn(), "t1", {**USAGE_1, "output_tokens": 39}))
        self.assertIsNone(find_response(turn(), "t2", USAGE_1))
        self.assertIsNone(find_response(turn(), "t1", {"unknown": 1}))

    def test_hook_without_a_turn_id_matches_on_counts(self) -> None:
        self.assertEqual(find_response(turn(), None, USAGE_2).phase, "final_answer")

    def test_same_counts_twice_takes_the_last(self) -> None:
        records = [message("first"), usage("t1", USAGE_1), message("second"), usage("t1", USAGE_1)]

        self.assertEqual(find_response(records, "t1", USAGE_1).text, "second")

    def test_previous_turn_does_not_leak_into_the_next(self) -> None:
        # An interrupted turn leaves a response without a usage record.
        records = [message("left over"), *turn("t2")]

        self.assertEqual(find_response(records, "t2", USAGE_1).text, "I'll run the command now.")

    def test_unexpected_shapes_are_skipped(self) -> None:
        records = [
            {"type": "response_item"},
            {"type": "response_item", "payload": "text"},
            line("response_item", {"type": "message", "role": "assistant", "content": "plain"}),
            line("response_item", {"type": "message", "role": "assistant", "content": [None, {}]}),
            usage("t1", USAGE_1),
        ]

        found = find_response(records, "t1", USAGE_1)
        self.assertEqual((found.text, found.tool_calls), ("", []))


class LiveFileTests(unittest.TestCase):
    """The file as a hook sees it: the closing line of the request is missing."""

    def test_first_request_of_a_turn(self) -> None:
        found = find_response(turn()[:BEFORE_FIRST_USAGE], "t1", USAGE_1, "resp_1")

        self.assertEqual(found.text, "I'll run the command now.")
        self.assertEqual(found.tool_calls, [{"id": "call_1", "name": "exec"}])
        self.assertEqual(found.phase, "commentary")
        self.assertEqual((found.effort, found.summary), ("medium", "auto"))

    def test_later_request_starts_after_the_last_usage_record(self) -> None:
        found = find_response(turn()[:BEFORE_SECOND_USAGE], "t1", USAGE_2, "resp_2")

        # Not the first response, and not the tool output that follows its record.
        self.assertEqual(found.text, "The command printed 1.")
        self.assertEqual(found.tool_calls, [])
        self.assertEqual(found.phase, "final_answer")

    def test_tool_output_alone_is_not_a_response(self) -> None:
        # Up to the tool output of the first request: nothing of the second yet.
        self.assertIsNone(find_response(turn()[:7], "t1", USAGE_2, "resp_2"))

    def test_response_with_reasoning_only_is_found_with_no_text(self) -> None:
        found = find_response(turn()[:8], "t1", USAGE_2, "resp_2")

        self.assertEqual((found.text, found.tool_calls, found.phase), ("", [], None))

    def test_open_items_of_another_turn_are_not_taken(self) -> None:
        self.assertIsNone(find_response(turn("t1")[:BEFORE_FIRST_USAGE], "t2", USAGE_1))

    def test_closed_request_wins_over_open_items(self) -> None:
        records = [*turn()[:BEFORE_SECOND_USAGE]]

        self.assertEqual(find_response(records, "t1", USAGE_1).text, "I'll run the command now.")

    def test_response_id_decides_when_both_sides_have_one(self) -> None:
        # Same counts twice: the id picks the first, the counts alone the last.
        records = [
            message("first"),
            usage("t1", USAGE_1, "resp_a"),
            message("second"),
            usage("t1", USAGE_1, "resp_b"),
        ]

        self.assertEqual(find_response(records, "t1", USAGE_1, "resp_a").text, "first")
        self.assertEqual(find_response(records, "t1", USAGE_1).text, "second")
        # An id that is not in the file: the counts do not override it.
        self.assertIsNone(find_response(records, "t1", USAGE_1, "resp_c"))

    def test_request_without_output_items_has_no_response(self) -> None:
        # A compaction: its usage record follows the tool output of the request before.
        records = [*turn()[:7], usage("t1", USAGE_2, "resp_c")]

        self.assertIsNone(find_response(records, "t1", USAGE_2, "resp_c"))

    def test_record_without_an_id_is_matched_on_counts(self) -> None:
        records = [message("only"), usage("t1", USAGE_1)]

        self.assertEqual(find_response(records, "t1", USAGE_1, "resp_a").text, "only")


class ReadResponseTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "rollout.jsonl")

    def write(self, records: list[dict], *, tail: str = "") -> None:
        with open(self.path, "w", encoding="utf-8") as f:
            for record in records:
                f.write(json.dumps(record) + "\n")
            f.write(tail)

    def test_reads_the_request_from_the_file(self) -> None:
        self.write(turn(), tail='{"type": "response_item", "payl')  # a line still being written

        found = read_response(self.path, "t1", USAGE_2, wait_seconds=0)
        self.assertEqual(found.text, "The command printed 1.")

    def test_does_not_wait_when_the_items_are_in_the_file(self) -> None:
        def sleep(_: float) -> None:
            self.fail("must not wait")

        self.write(turn()[:BEFORE_SECOND_USAGE])

        found = read_response(self.path, "t1", USAGE_2, "resp_2", wait_seconds=5, sleep=sleep)
        self.assertEqual(found.text, "The command printed 1.")

    def test_waits_when_nothing_of_the_request_is_written_yet(self) -> None:
        records = turn()
        self.write(records[:7])  # ends with the tool output of the first request
        sleeps = []

        def sleep(seconds: float) -> None:
            sleeps.append(seconds)
            self.write(records[:BEFORE_SECOND_USAGE])

        found = read_response(self.path, "t1", USAGE_2, "resp_2", wait_seconds=5, sleep=sleep)
        self.assertEqual(found.text, "The command printed 1.")
        self.assertEqual(len(sleeps), 1)

    def test_gives_up_when_the_request_never_appears(self) -> None:
        self.write(turn())

        self.assertIsNone(read_response(self.path, "t1", {"input_tokens": 7}, wait_seconds=0))

    def test_no_file_no_path_or_no_counts_returns_at_once(self) -> None:
        def sleep(_: float) -> None:
            self.fail("must not wait")

        self.write(turn())
        self.assertIsNone(read_response(self.path + ".missing", "t1", USAGE_1, sleep=sleep))
        self.assertIsNone(read_response(None, "t1", USAGE_1, sleep=sleep))
        self.assertIsNone(read_response(self.path, "t1", None, sleep=sleep))
        self.assertIsNone(read_response(self.path, "t1", {"input_tokens": True}, sleep=sleep))


class ResponseDataTests(unittest.TestCase):
    RESPONSE = ModelResponse(
        text="x" * 50, tool_calls=[{"id": "c", "name": "exec"}], phase="commentary", effort="high"
    )

    def test_text_is_cut_and_its_full_length_kept(self) -> None:
        data = self.RESPONSE.response_data(ContentConfig(content_chars=10))

        self.assertEqual(data["text"], "x" * 10)
        self.assertEqual(data["text_chars"], 50)
        self.assertEqual(data["tool_calls"], [{"id": "c", "name": "exec"}])
        self.assertEqual(data["phase"], "commentary")

    def test_content_off_drops_only_the_text(self) -> None:
        data = self.RESPONSE.response_data(ContentConfig(content=False))

        self.assertNotIn("text", data)
        self.assertEqual(data["text_chars"], 50)
        self.assertEqual(data["tool_calls"], [{"id": "c", "name": "exec"}])

    def test_request_data_leaves_out_what_is_unknown(self) -> None:
        self.assertEqual(self.RESPONSE.request_data(), {"effort": "high"})
        self.assertEqual(ModelResponse().request_data(), {})

    def test_config_from_env(self) -> None:
        self.assertEqual(ContentConfig.from_env({}), ContentConfig(True, 4000))
        for value in ("false", "0", "OFF", " no "):
            self.assertFalse(ContentConfig.from_env({"AGENTGUARD_LLM_CONTENT": value}).content)
        self.assertTrue(ContentConfig.from_env({"AGENTGUARD_LLM_CONTENT": "true"}).content)
        self.assertEqual(
            ContentConfig.from_env({"AGENTGUARD_LLM_CONTENT_CHARS": "200"}).content_chars, 200
        )
        self.assertEqual(
            ContentConfig.from_env({"AGENTGUARD_LLM_CONTENT_CHARS": "-5"}).content_chars, 4000
        )


if __name__ == "__main__":
    unittest.main()
