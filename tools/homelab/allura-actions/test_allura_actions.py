"""Offline tests. All identities, connectors, records and clocks are synthetic."""
from datetime import datetime, timezone
import hashlib
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parent))
import allura_actions as app


def uid():
    return str(uuid4())


class Actions(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "routes.json"
        self.machine = uid()
        self.row = dict(label="Rain Garden", aliases=["garden", "rain-garden"], group="example",
                        workspace=uid(), device_sha256=hashlib.sha256(self.machine.encode()).hexdigest())
        self.other = dict(self.row, label="Other", aliases=[], group="other", workspace=uid())
        self.config = dict(origin="https://workspace.invalid", projects=[self.row, self.other])
        self.cap = dict(contract="allura-local-machine-v1", audience="allura-local-machine-v1",
                        kind="device", machineId=self.machine, groupId=self.row["group"],
                        workspaceId=self.row["workspace"], resource="https://workspace.invalid",
                        expiresAt="2099-04-03T00:00:00.000Z", ceiling=["memory:read", "memory:capture"])
        self.tools = ["memory_get", "memory_add", "memory_search"]
        self.items = []
        self.calls = []
        self.queries = []
        self.proposal = dict(id=uid(), state="pending", version=1, currentVersion=1)
        self.args = dict(project="garden", content="💧\n" + "rain " * 500,
                         operation_key="rain:2026.v1", source="fixture:🌽")
        preimage = ["capture-v1", "memory_add", self.row["group"], self.row["workspace"],
                    self.machine, self.args["content"], "conversation", None, {"source": self.args["source"]}]
        digest = hashlib.sha256(json.dumps(preimage, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        self.receipt = dict(group_id=self.row["group"], workspace_id=self.row["workspace"],
                            principal_id=self.machine, version="capture-v1", digest_version="capture-v1",
                            event_id=uid(), receipt_id=uid(), digest=digest, persistence="succeeded",
                            promotion="not_requested")
        self.source = dict(eventId=self.receipt["event_id"], summary="Captured evidence:\n" + self.args["content"][:1490])
        self.fail_tool = None
        self.write_config()
        # Never invoke a real enrollment, including on a test failure.
        self.start = self.enterContext(patch.object(app.subprocess, "Popen"))
        self.enterContext(patch.object(app.Session, "rpc", side_effect=self.rpc))

    def write_config(self):
        self.path.write_text(json.dumps(self.config))
        self.path.chmod(0o600)

    def rpc(self, method, params, **kw):
        if method == "initialize":
            return dict(serverInfo=dict(name="allura-local-machine"), protocolVersion=app.PROTOCOL)
        if method == "notifications/initialized":
            return None
        if method == "resources/read":
            return dict(contents=[dict(uri=app.IDENTITY, text=json.dumps(self.cap))])
        if method == "tools/list":
            return dict(tools=[dict(name=name) for name in self.tools])
        self.assertEqual(method, "tools/call")
        name = params["name"]
        self.calls.append(name)
        if self.fail_tool == name:
            raise RuntimeError("sensitive server error")
        if name == "memory_search":
            self.queries.append(params["arguments"]["query"])
            data = dict(groupId=self.row["group"], workspaceId=self.row["workspace"], items=self.items)
        else:
            data = dict(pending=self.proposal.copy(), captureReceipt=json.dumps(self.receipt))
            if name == "memory_get":
                data["source"] = self.source
        return dict(structuredContent=dict(contract="allura-consumer-v2", data=data),
                    _meta=dict(eligible=5, indexed=2))

    def ask(self, **args):
        return app.execute(self.path, app.ASK, dict(query="Next steps", **args))

    def save(self, **changes):
        return app.execute(self.path, app.SAVE, dict(self.args, **changes))

    def check(self):
        return app.execute(self.path, app.CHECK, dict(id=self.proposal["id"], project="Garden"))

    def test_menu_and_notification_cannot_write(self):
        stream = io.BytesIO(b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n'
                            b'{"jsonrpc":"2.0","method":"tools/call","params":{"name":"save_for_review"}}\n')
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(app.serve(self.path, stream), 0)
        self.assertEqual([t["name"] for t in json.loads(output.getvalue())["result"]["tools"]],
                         ["ask_allura", "save_for_review", "check_saved_item"])
        self.start.assert_not_called()

    def test_alias_and_active_project(self):
        self.assertEqual(self.ask()["error"], "project_required")
        self.config.update(active="Rain Garden")
        self.write_config()
        self.assertEqual(self.ask()["status"], "no_approved_match")
        self.assertEqual(self.ask(project="  RAIN- Garden  ")["project"], "Rain Garden")
        self.assertEqual(self.ask(project="no match")["error"], "project_unavailable")
        self.assertEqual(self.start.call_count, 2)
        self.assertEqual(self.start.call_args.args[0][1:], ["mcp", "Laptop", self.row["workspace"]])
        self.other["aliases"] = ["GARDEN"]
        self.write_config()
        self.assertEqual(self.ask(project="garden")["error"], "ambiguous_project")

    def test_origin_is_pinned_and_never_changes_launcher(self):
        self.config["origin"] = "http://workspace.invalid"
        self.write_config()
        self.assertEqual(self.check()["error"], "invalid_origin")
        self.start.assert_not_called()
        self.config["origin"] = "https://other.invalid"
        self.write_config()
        self.assertEqual(self.check()["error"], "identity_mismatch")
        self.assertEqual(self.calls, [])

    def test_private_config_and_profile(self):
        self.path.chmod(0o644)
        self.assertEqual(self.save()["error"], "private_configuration_required")
        self.write_config()
        with patch.dict(app.os.environ, HERMES_PROFILE="someone"):
            self.assertEqual(self.check()["error"], "wrong_profile")
        self.start.assert_not_called()

    def test_wire_size_includes_envelope_and_ascii_escaping(self):
        for text in ("A" * 8192, "💧" * 700):
            self.assertEqual(self.save(content=text)["error"], "invalid_size")
        self.assertFalse((self.path.parent / "receipts").exists())
        self.start.assert_not_called()

    def test_invalid_arguments_never_launch(self):
        for changes in (dict(operation_key=""), dict(content=" "), dict(approved=True),
                        dict(source="\0"), dict(workspace_id=uid())):
            self.assertIn("error", self.save(**changes))
        self.assertIn("error", self.ask(project="garden", limit=True))
        self.assertIn("error", self.ask(project="garden", include_history=1))
        self.start.assert_not_called()

    def test_live_scope_and_permissions_on_every_action(self):
        self.assertEqual(self.ask(project="other")["error"], "identity_mismatch")
        for key in ("machineId", "workspaceId", "groupId", "audience", "resource"):
            with patch.dict(self.cap, {key: uid()}):
                self.assertEqual(self.save()["error"], "identity_mismatch")
        with patch.dict(self.cap, ceiling=["memory:read"]):
            self.assertEqual(self.save()["error"], "permission_denied")
        self.tools.remove("memory_get")
        self.assertEqual(self.save()["error"], "action_unavailable")
        self.row["actions"] = ["ask_allura"]
        self.write_config()
        self.assertEqual(self.check()["error"], "action_unavailable")
        self.assertEqual(self.calls, [])

    def test_lifetime_requires_explicit_server_and_local_match(self):
        self.cap["expiresAt"] = "until-revoked"
        self.assertEqual(self.check()["error"], "unexpected_lifetime")
        self.row["persistent"] = True
        self.write_config()
        self.assertEqual(self.check()["state"], "pending")
        for expiry in (None, "", "1999-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000+01:00", "forever"):
            self.cap["expiresAt"] = expiry
            self.assertIn("error", self.check())
        self.assertEqual(self.calls, ["memory_get"])

    def test_ask_distinguishes_no_match_failure_and_history(self):
        self.assertEqual(self.ask(project="garden")["history"], "off")
        result = self.ask(project="garden", include_history=True)
        self.assertEqual(result["history"], "unavailable")
        self.assertEqual(result["index_coverage"], "partial")
        self.items.append(dict(id=uid(), knowledgeId=uid(), state="approved", excerpt="Approved."))
        self.assertEqual(self.ask(project="garden")["status"], "approved_matches")
        self.items[0]["state"] = "pending"
        self.assertIn("error", self.ask(project="garden"))
        self.fail_tool = "memory_search"
        self.assertEqual(self.ask(project="garden"), dict(project="Rain Garden", error="verification_failed"))

    def test_replay_uses_current_status_without_rewriting(self):
        self.assertEqual(self.save()["state"], "pending")
        self.proposal.update(state="approved", currentVersion=2)
        self.assertEqual(self.save()["state"], "approved")
        self.assertEqual(self.save(source="different")["error"], "operation_key_conflict")
        current = self.check()
        self.assertEqual(current["review_version"], 2)
        self.assertNotIn("original_excerpt", current)
        self.assertEqual(self.calls, ["memory_add", "memory_get", "memory_get", "memory_get"])
        for path in (self.path.parent / "receipts").iterdir():
            self.assertNotIn("rain", path.read_text())
            self.assertNotIn("fixture", path.read_text())

    def receipt_file(self):
        return self.path.parent / "receipts" / app.sha(self.args["operation_key"].encode())

    def check_id(self, **kwargs):
        return app.execute(self.path, app.CHECK, dict(id=self.proposal["id"], **kwargs))

    def test_original_scope_routes_by_id_after_relabel(self):
        self.assertEqual(self.save()["state"], "pending")
        pin = json.loads(self.receipt_file().read_bytes())
        self.assertRegex(pin["scope_sha256"], "^[a-f0-9]{64}$")
        for value in (self.machine, self.row["workspace"], self.config["origin"], self.row["group"]):
            self.assertNotIn(value, self.receipt_file().read_text())
        self.row.update(label="Updated name", aliases=[])
        self.write_config()
        self.assertEqual(self.check_id()["project"], "Updated name")
        self.assertEqual(self.calls, ["memory_add", "memory_get", "memory_get"])
        self.assertEqual(self.ask()["error"], "project_required")

    def test_never_probe_other_projects_or_override_active_scope(self):
        self.assertEqual(self.save()["state"], "pending")
        self.start.reset_mock()
        self.assertEqual(self.check_id(project="Other")["error"], "receipt_scope_mismatch")
        self.config.update(active="Other")
        self.write_config()
        self.assertEqual(self.check_id()["error"], "receipt_scope_mismatch")
        self.config.pop("active")
        self.config["projects"] = [self.other]
        self.write_config()
        self.assertEqual(self.check_id()["error"], "receipt_scope_unavailable")
        self.start.assert_not_called()

    def test_receipt_route_still_requires_current_registration_and_permission(self):
        self.assertEqual(self.save()["state"], "pending")
        self.start.reset_mock()
        with patch.dict(self.row, device_sha256=app.sha(uid().encode())):
            self.write_config()
            self.assertEqual(self.check_id()["error"], "receipt_scope_unavailable")
        with patch.dict(self.row, actions=[app.ASK]):
            self.write_config()
            self.assertEqual(self.check_id()["error"], "action_unavailable")
        self.start.assert_not_called()
        self.write_config()
        with patch.dict(self.cap, machineId=uid()):
            self.assertEqual(self.check_id()["error"], "identity_mismatch")
        self.assertEqual(self.calls, ["memory_add", "memory_get"])

    def test_incomplete_pin_cannot_select_a_project(self):
        self.assertEqual(self.save()["state"], "pending")
        self.start.reset_mock()
        f = self.receipt_file()
        pin = json.loads(f.read_bytes())
        for field, value in (("digest", None), ("receipt_sha256", "bad"), ("scope_sha256", 1)):
            with self.subTest(field=field):
                f.write_bytes(app.encode(dict(pin, **{field: value})))
                self.assertEqual(self.check_id()["error"], "invalid_receipt")
        self.start.assert_not_called()

    def test_old_receipts_keep_exact_checks_without_automatic_scope_guessing(self):
        self.assertEqual(self.save()["state"], "pending")
        f = self.receipt_file()
        pin = json.loads(f.read_bytes())
        pin.pop("scope_sha256", None)
        f.write_bytes(app.encode(pin))
        self.assertEqual(self.check_id()["error"], "project_required")
        self.assertEqual(self.check()["state"], "pending")
        self.assertEqual(f.read_bytes(), app.encode(pin))
        self.assertEqual(self.save()["state"], "pending")
        self.assertEqual(f.read_bytes(), app.encode(pin))

    def test_scope_reserved_on_uncertain_delivery_and_checked_before_retry(self):
        self.fail_tool = "memory_add"
        self.assertEqual(self.save()["error"], "save_unverified")
        pin = json.loads(self.receipt_file().read_bytes())
        self.assertRegex(pin["scope_sha256"], "^[a-f0-9]{64}$")
        pin.update(scope_sha256="0" * 64)
        self.receipt_file().write_bytes(app.encode(pin))
        self.fail_tool = None
        self.assertEqual(self.save()["error"], "operation_key_conflict")
        self.assertEqual(self.calls, ["memory_add"])

    def test_unknown_delivery_is_bound_to_payload(self):
        self.fail_tool = "memory_add"
        self.assertEqual(self.save(), dict(project="Rain Garden", error="save_unverified",
                         reconcile="Keep the original key and payload. Verify delivery before retrying."))
        self.assertEqual(self.save(content="changed")["error"], "operation_key_conflict")
        self.fail_tool = None
        self.assertEqual(self.save()["state"], "pending")
        self.assertEqual(self.calls, ["memory_add", "memory_add", "memory_get"])

    def test_unknown_readback_keeps_id(self):
        self.fail_tool = "memory_get"
        result = self.save()
        self.assertEqual(result["error"], "readback_unverified")
        self.assertEqual(result["id"], self.proposal["id"])
        self.fail_tool = None
        self.assertEqual(self.save()["state"], "pending")
        self.assertEqual(self.calls, ["memory_add", "memory_get", "memory_get"])

    def test_receipt_digest_and_original_source(self):
        for field in ("digest", "group_id", "workspace_id", "principal_id"):
            with patch.dict(self.receipt, {field: "a" * 64}):
                self.assertEqual(self.save()["error"], "save_unverified")
        with patch.dict(self.source, eventId=uid()):
            self.assertEqual(self.save()["error"], "readback_unverified")
        with patch.dict(self.source, summary="Captured evidence:\nwrong"):
            self.assertEqual(self.save()["error"], "readback_unverified")
        self.assertEqual(self.save()["state"], "pending")


    def decisions(self):
        self.row["decisions"] = "allura-decisions-v1"
        self.write_config()
        self.cap.update(decisionContract=self.row["decisions"], generation=1)
        now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        self.receipt.update(accepted_at=now, indexing="pending", proposal="not_generated")
        native = dict(proposalId=self.proposal["id"], receiptId=self.receipt["receipt_id"],
                      eventId=self.receipt["event_id"], digest=self.receipt["digest"], acceptedAt=now)
        self.policy = dict(state="approved", actor="policy", receiptId=uid(), sourceId="garden",
                           version=1, policyRevision=1, decidedAt=now, reason="eligible routine evidence")
        self.header = dict(groupId=self.row["group"], workspaceId=self.row["workspace"],
                           contract=self.row["decisions"], machineId=self.machine,
                           generation=1, native=native, verifiedAt=now)
        self.answer = dict(self.policy, title="Garden", decision="Use rain barrels.", why="Save water.")
        del self.answer["reason"]
        self.search = dict(item=self.answer, query="Next steps", requested="Auto", effective="Auto", coverage="complete")
        self.get_policy = self.policy
        self.native_coverage = dict(eligible=5, indexed=2)

        def extended(method, params, **kw):
            response = self.rpc(method, params, **kw)
            if method == "initialize":
                self.assertEqual(params["capabilities"]["experimental"]["allura/decisions"]["contract"],
                                 self.row["decisions"])
            if method == "tools/call":
                name = params["name"]
                extra = self.search if name == "memory_search" else dict(
                    policy=self.get_policy if name == "memory_get" else self.policy)
                if name == "memory_get" and hasattr(self, "approval"):
                    extra.update(approval=self.approval)
                response["_meta"] = dict(self.native_coverage, decisions=dict(self.header, **extra))
            return response
        self.enterContext(patch.object(app.Session, "rpc", side_effect=extended))

    def test_independent_review_is_separate_from_immutable_hold(self):
        self.decisions()
        self.policy.update(actor="agent", state="held", reason="independent review")
        self.answer.update(actor="human", receiptId=uid())
        self.search.update(requested="SOC 2", effective="SOC 2")
        saved = self.save()
        self.assertEqual(saved["policy"], self.policy)
        self.proposal.update(state="approved")
        self.assertEqual(set(self.check()), {"project", "error"})
        self.approval = dict(self.answer)
        self.assertEqual(self.ask(project="garden")["decision"], self.approval)
        self.assertEqual(self.save()["approval"], self.answer)
        self.assertEqual(self.calls.count("memory_add"), 1)
        checked = self.check()
        self.assertEqual(checked["historical_policy"], self.policy)
        self.assertEqual(checked["native"], saved["native"])
        self.assertIsNone(checked["policy"])
        self.assertEqual(checked["approval"], self.answer)
        for changes in (dict(sourceId="different"), dict(version=True), dict(policyRevision=2),
                        dict(actor="policy"), dict(receiptId=self.policy["receiptId"]),
                        dict(receiptId=self.receipt["event_id"]), dict(state="held"),
                        dict(why=" "), dict(secret="unexpected"), dict(decidedAt="2022-01-01T00:00:00.000Z")):
            with patch.dict(self.approval, changes):
                self.assertEqual(set(self.check()), {"project", "error"})
        for state in ("rejected", "pending", "needs_evidence"):
            with patch.dict(self.proposal, state=state):
                self.assertEqual(set(self.check()), {"project", "error"})
        for changes in (dict(effective="Held"), dict(requested="Auto", effective="Auto")):
            with patch.dict(self.search, changes):
                self.assertEqual(set(self.ask(project="garden")), {"project", "error"})
        with patch.dict(self.answer, actor="policy"):
            self.assertEqual(set(self.ask(project="garden")), {"project", "error"})
        with patch.dict(self.get_policy, receiptId=uid()):
            self.assertEqual(set(self.check()), {"project", "error"})

    def test_auto_requires_bound_independent_evidence_for_human_head(self):
        self.decisions()
        self.answer.update(actor="human", receiptId=uid())
        self.assertEqual(set(self.ask(project="garden")), {"project", "error"})
        review = dict(receiptId=self.answer["receiptId"], policyRevision=1, sourceId="garden", version=1,
                      decision="human-review-v1")
        self.search.update(review=review)
        self.assertEqual(self.ask(project="garden")["decision"], self.answer)
        for changes in (dict(receiptId=uid()), dict(sourceId="other"), dict(policyRevision=2),
                        dict(version=True), dict(decision="policy"), dict(extra=True)):
            with patch.dict(review, changes):
                self.assertEqual(set(self.ask(project="garden")), {"project", "error"})
        with patch.dict(self.answer, actor="policy"):
            self.assertEqual(set(self.ask(project="garden")), {"project", "error"})
        self.save()
        self.proposal.update(state="approved")
        self.approval = dict(self.answer)
        self.assertEqual(set(self.check()), {"project", "error"})
        self.header.update(review=review)
        self.assertEqual(self.check()["approval"], self.answer)
        with patch.dict(review, sourceId="other"):
            self.assertEqual(set(self.check()), {"project", "error"})

    def test_extension_required_before_writing(self):
        self.row["decisions"] = "allura-decisions-v1"
        self.write_config()
        self.assertEqual(self.save()["error"], "decision_contract_unavailable")
        self.cap.update(decisionContract="v2", generation=1)
        self.assertEqual(self.save()["error"], "decision_contract_unavailable")
        self.assertEqual(self.calls, [])

    def test_separate_native_and_policy_receipts(self):
        self.decisions()
        saved = self.save()
        self.assertEqual(saved["state"], "pending")
        self.assertEqual(saved["policy"], self.policy)
        self.assertEqual(saved["native"]["receiptId"], self.receipt["receipt_id"])
        self.assertEqual(self.check()["policy"], saved["policy"])
        self.assertEqual(self.save(), saved)
        self.assertEqual(self.calls.count("memory_add"), 1)
        self.get_policy = dict(self.policy, receiptId=uid())
        self.assertEqual(self.save()["error"], "readback_unverified")
        self.get_policy = None
        self.assertEqual(self.save()["error"], "readback_unverified")
        self.assertEqual(set(self.check()), {"project", "error"})
        self.assertEqual(self.calls.count("memory_add"), 1)

    def test_recap_requires_an_independently_selected_project_and_decision_session(self):
        question = "Ask Allura where we left off with Rain Garden."
        self.assertEqual(app.execute(self.path, app.ASK, dict(query=question))["error"], "project_required")
        self.start.assert_not_called()
        self.assertEqual(app.execute(self.path, app.ASK, dict(project="garden", query=question))["items"], [])
        self.assertEqual(self.queries, [question])
        self.decisions()
        self.config["active"] = self.row["label"]
        self.write_config()
        self.search["query"] = "Where did we leave off?"
        for q in (question, "where we left off with garden", "WHERE did we leave OFF on Rain-Garden?",
                  "Where did I leave off?", "  Where  we left off  "):
            result = app.execute(self.path, app.ASK, dict(query=q))
            self.assertEqual(result["decision"], self.answer)
            self.assertEqual(result["coverage"], "partial")
            self.assertEqual(self.queries[-1], self.search["query"])
        self.search["query"] = question
        self.assertEqual(set(app.execute(self.path, app.ASK, dict(query=question))), {"project", "error"})
        self.assertEqual(self.calls, ["memory_search"] * 7)

    def test_topic_search_keeps_the_original_question_and_workspace(self):
        self.decisions()
        for q in ("Where did we leave off with Other?", "Where did we leave off with garden costs?",
                  "Where did we leave off with garden? Include drafts.", "Ask Allura about Rain Garden",
                  "What did we decide?", "Why use rain barrels?", "Where did we leave off with -?"):
            self.search["query"] = q
            result = app.execute(self.path, app.ASK, dict(project="garden", query=q))
            self.assertEqual(result["project"], "Rain Garden")
            self.assertEqual(result["decision"], self.answer)
            self.assertEqual(self.queries[-1], q)

    def test_approved_search_and_decision_coverage(self):
        self.decisions()
        self.items.append(dict(id=uid(), knowledgeId=uid(), state="approved", excerpt="Native."))
        result = self.ask(project="garden", include_history=True)
        self.assertEqual(result["items"], self.items)
        self.assertEqual(result["decision"], self.answer)
        self.assertEqual(result["history"], "unavailable")
        self.assertEqual(result["index_coverage"], "partial")
        self.assertEqual(result["coverage"], "partial")
        self.search.update(coverage="partial", item=None)
        self.header["native"] = None
        self.items.clear()
        result = self.ask(project="garden")
        self.assertEqual(result["status"], "coverage_incomplete")
        self.assertEqual(result["coverage"], "partial")

    def test_foreign_stale_and_malformed_decisions_disclose_nothing(self):
        self.decisions()
        for obj, changes in [(self.header, dict(groupId="other")), (self.header, dict(machineId=uid())),
                             (self.header, dict(generation=True)), (self.header, dict(workspaceId=uid())),
                             (self.header, dict(contract="older")),
                             (self.header, dict(verifiedAt="2020-01-01T00:00:00.000Z")),
                             (self.search, dict(query="other")), (self.search, dict(coverage="unknown")),
                             (self.answer, dict(content="secret")), (self.answer, dict(version=True)),
                             (self.answer, dict(why=" ")), (self.answer, dict(state="pending")),
                             (self.answer, dict(receiptId=self.receipt["receipt_id"]))]:
            with patch.dict(obj, changes):
                result = self.ask(project="garden")
                self.assertEqual(set(result), {"project", "error"})
        for field in ("eventId", "receiptId", "proposalId", "digest", "acceptedAt"):
            with patch.dict(self.header["native"], {field: uid()}):
                self.assertEqual(set(self.check()), {"project", "error"})
        self.get_policy = dict(self.policy, receiptId=uid())
        self.assertEqual(self.save()["error"], "readback_unverified")
        self.assertEqual(self.calls.count("memory_add"), 1)


    def test_version_and_provider_limits_apply_only_on_selected_route(self):
        self.other["decisions"] = "future"
        self.write_config()
        self.assertEqual(self.ask(project="garden")["status"], "no_approved_match")
        self.assertEqual(self.ask(project="other")["error"], "decision_contract_unavailable")
        self.row["decisions"] = app.DECISIONS
        self.write_config()
        for provider in ("x" * 201, "🌽" * 100 + "x"):
            self.assertEqual(self.save(source=provider)["error"], "invalid_size")
        self.assertEqual(self.start.call_count, 1)
        self.assertFalse((self.path.parent / "receipts").exists())

    def test_uncertain_delivery_cannot_downgrade(self):
        self.decisions()
        self.fail_tool = "memory_add"
        self.assertEqual(self.save(), dict(project="Rain Garden", error="save_unverified",
                         reconcile="Keep the same key, source and content. Do not start a new save. "
                                   "If delivery remains unclear, verify it with the project owner or operator."))
        self.assertEqual(self.calls, ["memory_add"])
        del self.row["decisions"], self.cap["decisionContract"]
        self.write_config()
        self.fail_tool = None
        with patch.object(app.Session, "rpc", side_effect=self.rpc):
            self.assertEqual(self.save()["error"], "operation_key_conflict")
        self.assertEqual(self.calls, ["memory_add"])

    def test_revised_proposal_withholds_approval_and_excerpt(self):
        self.decisions()
        self.policy.update(actor="agent", state="held", reason="independent review")
        saved = self.save()
        self.proposal["currentVersion"] = 2
        self.header["historical"] = True
        checked = self.check()
        self.assertEqual(checked["review_version"], 2)
        self.assertEqual(checked["state"], "pending")
        self.assertEqual(checked["historical_policy"], saved["policy"])
        self.assertEqual(checked["native"], saved["native"])
        self.assertIsNone(checked["policy"])
        self.assertNotIn("original_excerpt", checked)
        self.assertNotIn("approval", checked)
        self.assertEqual(self.save(), checked)
        self.assertEqual(self.calls.count("memory_add"), 1)
        self.proposal["state"] = "approved"
        self.approval = dict(self.answer, actor="human", receiptId=uid())
        self.assertEqual(set(self.check()), {"project", "error"})

    def test_check_pins_original_receipts_across_native_review(self):
        self.decisions()
        self.assertEqual(self.save()["state"], "pending")
        with patch.dict(self.receipt, receipt_id=uid()):
            with patch.dict(self.header["native"], receiptId=self.receipt["receipt_id"]):
                self.assertEqual(set(self.check()), {"project", "error"})
        self.get_policy = dict(self.policy, receiptId=uid())
        self.assertEqual(set(self.check()), {"project", "error"})
        self.get_policy = self.policy
        for state, version in [("approved", 1), ("rejected", 1), ("pending", 2)]:
            self.proposal.update(state=state, currentVersion=version)
            reviewed = self.check()
            self.assertEqual(reviewed["state"], state)
            self.assertEqual(reviewed["historical_policy"], self.policy)
            self.assertIsNone(reviewed["policy"])
            self.assertEqual(self.save()["state"], state)
            for invalid in (None, dict(self.policy, receiptId=uid())):
                self.get_policy = invalid
                self.assertEqual(set(self.check()), {"project", "error"})
                self.assertEqual(self.save()["error"], "readback_unverified")
            self.get_policy = self.policy
        self.assertEqual(self.calls.count("memory_add"), 1)

    def test_degraded_native_index_is_never_an_empty_complete_search(self):
        self.decisions()
        self.native_coverage.update(indexed=5, degraded=True)
        self.search.update(item=None)
        self.header.update(native=None)
        result = self.ask(project="garden")
        self.assertEqual(result["index_coverage"], "degraded")
        self.assertEqual(result["coverage"], "degraded")
        self.assertEqual(result["status"], "coverage_incomplete")

    def test_complete_native_coverage_cannot_mask_partial_decisions_or_staleness(self):
        self.decisions()
        self.native_coverage.update(indexed=5)
        self.search.update(coverage="partial")
        self.assertEqual(self.ask(project="garden")["coverage"], "partial")
        with patch.dict(self.search, item=None), patch.dict(self.header, native=None):
            empty = self.ask(project="garden")
            self.assertEqual(empty["index_coverage"], "complete")
            self.assertEqual(empty["status"], "coverage_incomplete")
            self.assertEqual(empty["items"], [])
        for date in ("2020-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"):
            self.header["verifiedAt"] = self.header["native"]["acceptedAt"] = self.answer["decidedAt"] = date
            self.assertEqual(set(self.ask(project="garden")), {"project", "error"})


class Stdio(unittest.TestCase):
    def test_fixed_launcher_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            machine, workspace = uid(), uid()
            script = home / ".local/bin/allura-project"
            script.parent.mkdir(parents=True)
            script.write_text('''#!/usr/bin/python3 -I
import sys,json
assert sys.argv[1:3] == ["mcp", "Laptop"]
for line in sys.stdin:
    req=json.loads(line)
    if "id" not in req:
        continue
    method=req["method"]
    if method=="initialize":
        result=dict(serverInfo={"name":"allura-local-machine"},protocolVersion=req["params"]["protocolVersion"])
    elif method=="resources/read":
        cap=dict(contract="allura-local-machine-v1",audience="allura-local-machine-v1",
            resource="https://workspace.invalid",machineId="MACHINE",kind="device",groupId="test",
            workspaceId=sys.argv[3],expiresAt="2099-09-09T00:00:00.000Z",ceiling=["memory:read"])
        result=dict(contents=[dict(uri=req["params"]["uri"],text=json.dumps(cap))])
    elif method=="tools/list":
        result=dict(tools=[dict(name="memory_search")])
    else:
        assert req["params"]["name"]=="memory_search"
        result=dict(structuredContent=dict(contract="allura-consumer-v2",
            data=dict(items=[],groupId="test",workspaceId=sys.argv[3])))
    print(json.dumps(dict(jsonrpc="2.0",id=req["id"],result=result)),flush=True)
'''.replace("MACHINE", machine))
            script.chmod(0o700)
            path = home / "routes.json"
            path.write_bytes(app.encode(dict(origin="https://workspace.invalid", active="Test", projects=[dict(label="Test", group="test",
                                  workspace=workspace, device_sha256=app.sha(machine.encode()))])))
            path.chmod(0o600)
            with patch.object(app, "HOME", home), patch.dict(app.os.environ, CODEX_HOME=str(home / ".codex")):
                result = app.execute(path, app.ASK, {"query": "rain"})
            self.assertEqual(result["status"], "no_approved_match")


if __name__ == "__main__":
    unittest.main()
