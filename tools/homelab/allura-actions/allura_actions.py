#!/usr/bin/python3
"""One Codex interface over independently enrolled local Allura workspaces."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit
import uuid

HOME = Path.home()
DECISIONS = "allura-decisions-v1"
PROTOCOL = "2025-03-26"
CLIENT = {"name": "allura-actions", "version": "1"}
IDENTITY = "allura://identity/capabilities"
KEY_PATTERN = r"^[A-Za-z0-9._:-]{1,128}$"
ASK, SAVE, CHECK = "ask_allura", "save_for_review", "check_saved_item"
NEEDED = {ASK: {"memory_search"}, SAVE: {"memory_add", "memory_get"}, CHECK: {"memory_get"}}


def tool(name, description, required, **fields):
    project = dict(type="string", description="Exact project name. Ask once if unclear. "
                   "Ignore quoted examples. Omit only with a verified active project.")
    if name == CHECK:
        project["description"] = ("Exact original project. Omit only with a verified active project "
                                  "or a saved receipt bound to one configured project.")
    title = "Ask Allura" if name == ASK else name.replace("_", " ").capitalize()
    return dict(name=name, title=title, description=description,
                annotations=dict(readOnlyHint=name != SAVE, destructiveHint=False,
                                 idempotentHint=True, openWorldHint=False),
                inputSchema=dict(type="object", properties=dict(project=project, **fields),
                                 required=required, additionalProperties=False))


TOOLS = [
    tool(ASK, "Find approved project memories. Use short topic words for a recap. "
         "Only include history on explicit request.", ["query"],
         query=dict(type="string", minLength=1, maxLength=160),
         limit=dict(type="integer", minimum=1, maximum=20), include_history=dict(type="boolean")),
    tool(SAVE, "Save under the project’s current policy and check the outcome. Keep the same key, "
         "source and content on reconciliation. Never use this action to check a saved item.",
         ["content", "source", "operation_key"], content=dict(type="string", minLength=1, maxLength=8192,
         description="Keep captures concise. The entire JSON request, including escapes, must fit in 8192 bytes."),
         source=dict(type="string", minLength=1, maxLength=1024),
         operation_key=dict(type="string", pattern=KEY_PATTERN)),
    tool(CHECK, "Check a saved proposal's current review status using its original "
         "project and pending ID.", ["id"], id=dict(type="string", format="uuid")),
]


class Blocked(Exception):
    """Only fixed public messages cross the tool boundary."""


def require(condition, status="verification_failed"):
    if not condition:
        raise Blocked(status)


def unique(entries):
    result = dict(entries)
    require(len(result) == len(entries), "duplicate_field")
    return result


def decode(value):
    return json.loads(value, object_pairs_hook=unique)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                      allow_nan=False).encode()


def sha(value):
    return hashlib.sha256(value).hexdigest()


def identifier(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def private(path, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    require(expected(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "private_configuration_required")


def normalize(name):
    return " ".join(name.replace("-", " ").casefold().split())


def receipt_scope(origin, row):
    # Labels and aliases can change. No operation content or raw identity
    # goes into this hint. The connected session still verifies the grant.
    return sha(encode(["receipt-scope-v1", origin, row["group"], row["workspace"], row["device_sha256"]]))


def select_project(path, name, args):
    return resolve_project(path, name, args)[0]


def resolve_project(path, name, args):
    require(not os.getenv("HERMES_HOME") and not os.getenv("HERMES_PROFILE") and
            Path(os.getenv("CODEX_HOME", HOME / ".codex")).resolve() == (HOME / ".codex").resolve(),
            "wrong_profile")
    private(path.parent, directory=True)
    private(path)
    config = decode(path.read_bytes())
    require(config.keys() <= {"projects", "active", "origin"} and type(config["projects"]) is list)
    origin = config["origin"]
    parsed = urlsplit(origin)
    require(parsed.scheme == "https" and parsed.hostname and parsed.username is None
            and parsed.password is None and origin == "https://" + parsed.netloc
            and origin.isascii() and origin.isprintable() and " " not in origin
            and parsed.port != 0, "invalid_origin")
    routes, workspaces = {}, set()
    for row in config["projects"]:
        require(row.keys() <= {"label", "aliases", "group", "workspace", "device_sha256", "actions", "persistent", "decisions"})
        require(identifier(row["workspace"]) and row["workspace"] not in workspaces
                and re.fullmatch("[0-9a-f]{64}", row["device_sha256"])
                and type(row.get("aliases", [])) is list and type(row.get("persistent", False)) is bool
                and isinstance(row["group"], str) and row["group"].strip())
        workspaces.add(row["workspace"])
        for alias in [row["label"], *row.get("aliases", [])]:
            key = normalize(alias)
            require(key and routes.get(key, row) is row, "ambiguous_project")
            routes[key] = row
    pin = check_pins(path.parent / "receipts", args["id"]) if name == CHECK and "id" in args else None
    label = args.get("project", config.get("active"))
    scoped = pin is not None and "scope_sha256" in pin
    if scoped and "project" not in args and "active" not in config:
        matches = [r for r in config["projects"] if receipt_scope(origin, r) == pin["scope_sha256"]]
        require(len(matches) == 1, "receipt_scope_unavailable")
        label = matches[0]["label"]
    require(isinstance(label, str) and label.strip(), "project_required")
    row = routes.get(normalize(label))
    require(row is not None and ("project" in args or row["label"] == label), "project_unavailable")
    require("decisions" not in row or row["decisions"] == DECISIONS, "decision_contract_unavailable")
    if name == SAVE and "decisions" in row:
        require(len(args["source"].encode("utf-16-le")) <= 400, "invalid_size")
    if "actions" in row:
        require(type(row["actions"]) is list and name in row["actions"]
                and set(row["actions"]) <= NEEDED.keys(), "action_unavailable")
    if scoped:
        require(receipt_scope(origin, row) == pin["scope_sha256"], "receipt_scope_mismatch")
    return dict(row, origin=origin), pin


def capture_arguments(args):
    return dict(content=args["content"], metadata=dict(source=args["source"]),
                idempotency_key=args["operation_key"])


def validate(name, args):
    require(name in NEEDED and type(args) is dict, "invalid_action")
    schema = next(t["inputSchema"] for t in TOOLS if t["name"] == name)
    require(set(schema["required"]) <= args.keys() <= schema["properties"].keys(), "invalid_arguments")
    for key, value in args.items():
        if key == "limit":
            require(type(value) is int and 1 <= value <= 20, "invalid_limit")
        elif key == "include_history":
            require(type(value) is bool, "invalid_history")
        else:
            require(isinstance(value, str) and value.strip() and "\0" not in value, "invalid_text")
    if name == ASK:
        require(len(args["query"].encode("utf-16-le")) <= 320, "invalid_query")
    if name == CHECK:
        require(identifier(args["id"]), "invalid_id")
    if name == SAVE:
        require(re.fullmatch(KEY_PATTERN, args["operation_key"]), "invalid_key")
        # The installed launcher serializes again with json.dumps defaults.
        # Initialize, identity and discovery use request numbers 1 through 3.
        packet = dict(jsonrpc="2.0", id=4, method="tools/call",
                      params=dict(name="memory_add", arguments=capture_arguments(args)))
        require(len(args["source"].encode("utf-16-le")) <= 2048
                and len(json.dumps(packet).encode()) <= 8192, "invalid_size")


class Session:
    def __init__(self, process, row):
        self.process = process
        self.row = row
        self.deadline = time.monotonic() + 24
        self.sequence = 0

    def rpc(self, method, params, notify=False):
        packet = dict(jsonrpc="2.0", method=method, params=params)
        if not notify:
            self.sequence += 1
            packet["id"] = self.sequence
        self.process.stdin.write(encode(packet) + b"\n")
        self.process.stdin.flush()
        if notify:
            return
        buf = bytearray()
        while b"\n" not in buf:
            remaining = self.deadline - time.monotonic()
            require(remaining > 0 and select.select([self.process.stdout], [], [], remaining)[0], "timeout")
            data = os.read(self.process.stdout.fileno(), 16384)
            require(data and len(buf) + len(data) <= 262144, "connection_failed")
            buf.extend(data)
        reply = decode(buf)
        require(reply["jsonrpc"] == "2.0" and type(reply["id"]) is int and reply["id"] == self.sequence)
        if "error" in reply:
            status = str(reply["error"].get("message", "")).split(".")[0]
            raise Blocked({"Allura HTTP 429": "rate_limited", "Allura HTTP 403": "forbidden",
                           "Allura HTTP 401": "authentication_failed"}.get(status, "lookup_failed"))
        result = reply["result"]
        require(result.get("isError", False) is False, "action_rejected")
        return result

    def verify(self, name):
        self.decisions = "decisions" in self.row
        offer = {"experimental": {"allura/decisions": {"contract": DECISIONS}}} if self.decisions else {}
        init = self.rpc("initialize", dict(protocolVersion=PROTOCOL, capabilities=offer, clientInfo=CLIENT))
        require(init["serverInfo"]["name"] == "allura-local-machine" and init["protocolVersion"] == PROTOCOL)
        self.rpc("notifications/initialized", {}, notify=True)
        identity, = self.rpc("resources/read", {"uri": IDENTITY})["contents"]
        cap = decode(identity["text"])
        self.machine = cap["machineId"]
        require(identity["uri"] == IDENTITY and cap["kind"] == "device"
                and cap["contract"] == cap["audience"] == "allura-local-machine-v1"
                and cap["resource"] == self.row["origin"]
                and self.scoped(cap) and identifier(self.machine)
                and sha(self.machine.encode()) == self.row["device_sha256"], "identity_mismatch")
        if self.decisions:
            require(cap.get("decisionContract") == DECISIONS, "decision_contract_unavailable")
            self.generation = cap["generation"]
            require(positive(self.generation))
        else:
            require("decisionContract" not in cap, "decision_contract_unavailable")
        expiry = cap["expiresAt"]
        if expiry == "until-revoked":
            require(self.row.get("persistent") is True, "unexpected_lifetime")
        else:
            require(isinstance(expiry, str) and
                    re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", expiry),
                    "invalid_expiry")
            require(datetime.fromisoformat(expiry) > datetime.now(timezone.utc), "expired")
        require(type(cap["ceiling"]) is list and "memory:read" in cap["ceiling"]
                and (name != SAVE or "memory:capture" in cap["ceiling"]), "permission_denied")
        require(NEEDED[name] <= {t["name"] for t in self.rpc("tools/list", {})["tools"]},
                "action_unavailable")

    def scoped(self, data):
        return data["groupId"] == self.row["group"] and data["workspaceId"] == self.row["workspace"]

    def call(self, name, **arguments):
        result = self.rpc("tools/call", dict(name=name, arguments=arguments))
        body = result["structuredContent"]
        require(body["contract"] == "allura-consumer-v2")
        meta = result.get("_meta", {})
        require(type(meta) is dict and ("decisions" in meta) == self.decisions,
                "decision_contract_unavailable")
        return body["data"], meta


@contextmanager
def connected(row, name):
    command = [HOME / ".local/bin/allura-project", "mcp", "Laptop", row["workspace"]]
    env = dict(HOME=str(HOME), PATH="/usr/local/bin:/usr/bin:/bin", PYTHONDONTWRITEBYTECODE="1")
    with subprocess.Popen(command, cwd=HOME, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            session = Session(process, row)
            session.verify(name)
            yield session
        finally:
            try:
                process.stdin.close()
            except BrokenPipeError:
                pass
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()


def positive(value):
    return type(value) is int and 0 < value < 2 ** 53


def timestamp(value):
    require(isinstance(value, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
    return datetime.fromisoformat(value)


def decision_header(session, meta, *, query=None):
    row = meta["decisions"]
    common = {"contract", "machineId", "generation", "groupId", "workspaceId", "verifiedAt", "native"}
    fields = {"policy"} if query is None else {"item", "requested", "effective", "coverage", "query"}
    if query is None and "approval" in row:
        fields.add("approval")
    if "review" in row:
        fields.add("review")
        item = row["item"] if query is not None else row.get("approval")
        review = row["review"]
        require(item and item["actor"] == "human" and review.keys() ==
                {"decision", "receiptId", "policyRevision", "version", "sourceId"}
                and review["decision"] == "human-review-v1" and positive(review["policyRevision"])
                and positive(review["version"])
                and all(review[key] == item[key] for key in review.keys() - {"decision"}))
    if query is None and "historical" in row:
        require(row["historical"] is True and row["policy"] is not None)
        fields.add("historical")
    require(row.keys() == common | fields and row["contract"] == DECISIONS and session.scoped(row)
            and row["machineId"] == session.machine and positive(row["generation"])
            and row["generation"] == session.generation)
    verified = timestamp(row["verifiedAt"])
    require(0 <= (datetime.now(timezone.utc) - verified).total_seconds() <= 60)
    native = row["native"]
    if query is not None:
        require(row["query"] == query and row["coverage"] in ("complete", "partial")
                and row["requested"] in ("Auto", "SOC 2") and row["effective"] in (row["requested"], "Held"))
        if row["item"] is None:
            require(native is None)
            return row
    if native is not None or query is None:
        require(native.keys() == {"receiptId", "proposalId", "eventId", "digest", "acceptedAt"}
            and all(identifier(native[k]) for k in ("receiptId", "proposalId", "eventId"))
            and re.fullmatch("[0-9a-f]{64}", native["digest"]) and timestamp(native["acceptedAt"]) <= verified)
    item = row["item"] if query is not None else row["policy"]
    if item is not None:
        mode = row["effective"] if query is not None else None
        if mode == "Auto" and "review" in row:
            mode = "SOC 2"
        validate_decision(item, native, verified, mode)
    return row


def validate_decision(item, native, verified, mode):
    base = {"receiptId", "actor", "sourceId", "version", "policyRevision", "state", "decidedAt"}
    if mode is None:
        require(item.keys() == base | {"reason"}
                and ((item["state"], item["actor"]) in (("approved", "policy"), ("held", "agent"))))
    else:
        require(base | {"title", "decision", "why"} <= item.keys()
                <= base | {"title", "decision", "why", "owner", "next", "change", "blocker"}
                and item["state"] == "approved"
                and (mode, item["actor"]) in (("Auto", "policy"), ("SOC 2", "human")))
    require(positive(item["version"]) and item["version"] == 1 and positive(item["policyRevision"])
            and identifier(item["receiptId"]) and item["receiptId"] not in (native or {}).values()
            and timestamp(item["decidedAt"]) <= verified
            and (native is None or timestamp(native["acceptedAt"]) <= timestamp(item["decidedAt"])))
    for key in (item.keys() - base) | {"sourceId"}:
        text = item[key]
        require(isinstance(text, str) and text.strip() and "\0" not in text
                and len(text.encode("utf-16-le")) <= (400 if key == "sourceId" else 4096))


def bound_policy(session, meta, receipt, pending):
    row = decision_header(session, meta)
    require(row["native"] == dict(receiptId=receipt["receipt_id"], proposalId=pending["id"],
                                  eventId=receipt["event_id"], digest=receipt["digest"],
                                  acceptedAt=receipt["accepted_at"]))
    policy = row["policy"]
    # Only the original hold and capture belong to the immutable client pin.
    independent = policy and policy["state"] == "held" and policy["reason"] == "independent review"
    if "approval" in row:
        require((independent or policy and "review" in row) and pending["state"] == "approved" and pending["currentVersion"] == 1)
        approval = row["approval"]
        validate_decision(approval, row["native"], timestamp(row["verifiedAt"]), "SOC 2")
        require(all(approval[key] == policy[key] for key in ("sourceId", "version", "policyRevision"))
                and approval["receiptId"] != policy["receiptId"]
                and timestamp(approval["decidedAt"]) >= timestamp(policy["decidedAt"]))
    elif independent:
        require(pending["state"] != "approved")
    return dict(native=row["native"], policy=policy)


def decision_query(row, query):
    # Only shorten a recap after selecting and verifying the workspace.
    # A different name or a subject in the question stays a topic search.
    recap = re.fullmatch(r"(?:ask allura )?where (?:(?:we|i) left|did (?:we|i) leave) off"
                         r"(?: (?:with|on) (.+?))?[.?!]?", " ".join(query.split()), re.IGNORECASE)
    if recap:
        name = recap.group(1)
        if not name or normalize(name) in {normalize(n) for n in [row["label"], *row.get("aliases", [])]}:
            return "Where did we leave off?"
    return query


def ask(session, args):
    limit = args.get("limit", 5)
    query = decision_query(session.row, args["query"]) if session.decisions else args["query"]
    data, meta = session.call("memory_search", query=query, limit=limit)
    items = data["items"]
    require(session.scoped(data) and type(items) is list and len(items) <= limit)
    seen = set()
    for item in items:
        require(item.keys() == {"id", "knowledgeId", "state", "excerpt"}
                and identifier(item["id"]) and identifier(item["knowledgeId"])
                and item["state"] == "approved" and isinstance(item["excerpt"], str)
                and len(item["excerpt"]) <= 160 and item["id"] not in seen)
        seen.add(item["id"])
    coverage = "unverified"
    if "eligible" in meta or "indexed" in meta:
        eligible, indexed = meta["eligible"], meta["indexed"]
        require(type(eligible) is type(indexed) is int and 0 <= indexed <= eligible)
        coverage = "complete" if indexed == eligible else "partial"
    require(type(meta.get("degraded", False)) is bool)
    if meta.get("degraded"):
        coverage = "degraded"
    result = dict(status="approved_matches" if items else "no_approved_match", items=items,
                  index_coverage=coverage, history="unavailable" if args.get("include_history") else "off")
    if session.decisions:
        row = decision_header(session, meta, query=query)
        combined = row["coverage"] if coverage == "complete" else coverage
        result.update(coverage=combined, decision_coverage=row["coverage"], decision=row["item"],
                      requested=row["requested"], effective=row["effective"], verified_at=row["verifiedAt"],
                      native=row["native"])
        if row["item"]:
            result["status"] = "approved_matches"
        elif not items and combined != "complete":
            result["status"] = "coverage_incomplete"
    return result


def proposal(session, data):
    receipt = decode(data["captureReceipt"])
    pending = data["pending"]
    require(receipt["principal_id"] == session.machine and receipt["group_id"] == session.row["group"]
            and receipt["workspace_id"] == session.row["workspace"]
            and receipt["version"] == receipt["digest_version"] == "capture-v1"
            and receipt["persistence"] == "succeeded" and receipt["promotion"] == "not_requested"
            and identifier(receipt["event_id"]) and identifier(receipt["receipt_id"])
            and re.fullmatch("[0-9a-f]{64}", receipt["digest"]) and identifier(pending["id"])
            and type(pending["version"]) is int and pending["version"] == 1
            and type(pending["currentVersion"]) is int and pending["currentVersion"] >= 1
            and pending["state"] in ("pending", "needs_evidence", "approved", "rejected"))
    if session.decisions:
        require(receipt.keys() == {"principal_id", "group_id", "workspace_id", "version", "digest_version",
                                   "persistence", "promotion", "event_id", "receipt_id", "digest",
                                   "accepted_at", "proposal", "indexing"} and receipt["indexing"] == "pending"
                and receipt["proposal"] == "not_generated"
                and pending.keys() == {"id", "version", "currentVersion", "state"})
    return receipt, pending


def check_pins(folder, proposal_id):
    # Older receipts were keyed only by operation hash. Consult local
    # fingerprints only, never issue a history query or require a key.
    if not folder.exists():
        return None
    private(folder, directory=True)
    pin = None
    for path in folder.iterdir():
        if re.fullmatch("[0-9a-f]{64}", path.name):
            private(path)
            entry = decode(path.read_bytes())
            if entry.get("id") == proposal_id:
                fields = {"digest", "receipt_sha256"} | (entry.keys() & {"scope_sha256", "policy_sha256"})
                require(identifier(proposal_id) and all(isinstance(entry.get(k), str)
                        and re.fullmatch("[0-9a-f]{64}", entry[k]) for k in fields), "invalid_receipt")
                require(pin is None or pin == entry)
                pin = entry
    return pin


def inspect_item(session, proposal_id, pin=None, content=None):
    data, meta = session.call("memory_get", kind="pending", id=proposal_id)
    receipt, pending = proposal(session, data)
    source = data["source"]
    prefix = "Captured evidence:\n"
    summary = source["summary"]
    require(pending["id"] == proposal_id and source["eventId"] == receipt["event_id"]
            and summary.startswith(prefix) and len(prefix) < len(summary) <= 1509)
    if pin is not None:
        require(sha(encode(receipt)) == pin["receipt_sha256"] and receipt["digest"] == pin["digest"])
        require("policy_sha256" not in pin or session.decisions)
    if content is not None:
        require(summary == prefix + content[:1490])
    result = dict(status="verified", type="proposal", id=proposal_id, state=pending["state"],
                  review_version=pending["currentVersion"])
    if session.decisions:
        require(data.keys() == {"captureReceipt", "pending", "source"} and source.keys() == {"summary", "eventId"})
        binding = bound_policy(session, meta, receipt, pending)
        current = pending["state"] == "pending" and pending["currentVersion"] == 1
        if pin is not None and "policy_sha256" in pin:
            require(sha(encode(binding)) == pin["policy_sha256"])
        if not current or meta["decisions"].get("historical"):
            result["historical_policy"] = binding["policy"]
            binding["policy"] = None
        result.update(binding)
        if "approval" in meta["decisions"]:
            result["approval"] = meta["decisions"]["approval"]
    if content is None and pending["currentVersion"] == 1:
        result["original_excerpt"] = summary[len(prefix):]
    return result


def store(path, entry):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
        temp.write(encode(entry))
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(session, args, folder):
    content, key = args["content"], args["operation_key"]
    metadata = dict(source=args["source"])
    digest = sha(encode(["capture-v1", "memory_add", session.row["group"], session.row["workspace"],
                         session.machine, content, "conversation", None, metadata]))
    folder.mkdir(mode=0o700, exist_ok=True)
    private(folder, directory=True)
    path = folder / sha(key.encode())
    scope = receipt_scope(session.row["origin"], session.row)
    # Reserve before sending. A crash can only be reconciled with the same
    # identity, workspace, payload and key. The server serializes keyed replay.
    with (folder / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.exists():
            private(path)
            entry = decode(path.read_bytes())
            require(entry["digest"] == digest and entry.get("scope_sha256", scope) == scope,
                    "operation_key_conflict")
            if "id" in entry:
                require(identifier(entry["id"]) and re.fullmatch("[0-9a-f]{64}", entry["receipt_sha256"]))
        else:
            entry = {"digest": digest, "contract": session.row.get("decisions"), "scope_sha256": scope}
            store(path, entry)
        if "id" not in entry:
            require(entry.get("contract") == session.row.get("decisions"), "operation_key_conflict")
            try:
                data, meta = session.call("memory_add", **capture_arguments(args))
                receipt, pending = proposal(session, data)
                require(receipt["digest"] == digest)
                if session.decisions:
                    require(data.keys() == {"captureReceipt", "pending"})
                    binding = bound_policy(session, meta, receipt, pending)
                    require(binding["policy"] is not None)
                    entry["policy_sha256"] = sha(encode(binding))
                entry.update(id=pending["id"], receipt_sha256=sha(encode(receipt)))
                store(path, entry)
            except Exception:
                if session.decisions:
                    return dict(error="save_unverified", reconcile="Keep the same key, source and content. "
                                "Do not start a new save. If delivery remains unclear, "
                                "verify it with the project owner or operator.")
                return dict(error="save_unverified", reconcile="Keep the original key and payload. "
                            "Verify delivery before retrying.")
        try:
            return inspect_item(session, entry["id"], entry, content)
        except Exception:
            return dict(error="readback_unverified", id=entry["id"],
                        reconcile="Check this saved item in the original project. Do not save again.")


def execute(path, name, args):
    result = {}
    try:
        validate(name, args)
        row, pin = resolve_project(path, name, args)
        result["project"] = row["label"]
        with connected(row, name) as session:
            if name == ASK:
                result.update(ask(session, args))
            elif name == CHECK:
                result.update(inspect_item(session, args["id"], pin))
            else:
                result.update(save(session, args, path.parent / "receipts"))
    except Blocked as exc:
        result["error"] = str(exc)
    except BlockingIOError:
        result["error"] = "busy"
    except Exception:
        result["error"] = "verification_failed"
    return result


def dispatch(path, packet):
    require(packet["jsonrpc"] == "2.0")
    method, params = packet["method"], packet.get("params", {})
    if method == "initialize":
        return dict(protocolVersion=PROTOCOL, capabilities={"tools": {}}, serverInfo=CLIENT)
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call":
        result = execute(path, params["name"], params.get("arguments", {}))
        return dict(content=[dict(type="text", text=encode(result).decode())],
                    structuredContent=result, isError="error" in result)
    raise Blocked("unknown_method")


def serve(path, stream):
    while line := stream.readline(131073):
        if len(line) > 131072:
            return 1
        reply = dict(jsonrpc="2.0", id=None)
        try:
            packet = decode(line)
            if "id" not in packet:
                continue  # Notifications never execute an action.
            require(type(packet["id"]) in (int, str))
            reply["id"] = packet["id"]
            reply["result"] = dispatch(path, packet)
        except Exception:
            reply["error"] = dict(code=-32600, message="Invalid request")
        print(json.dumps(reply, separators=(",", ":")), flush=True)
    return 0


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("action", nargs="?", choices=NEEDED)
    options = parser.parse_args()
    if not options.action:
        return serve(options.config, sys.stdin.buffer)
    try:
        body = sys.stdin.buffer.read(131073)
        require(len(body) <= 131072)
        result = execute(options.config, options.action, decode(body))
    except Exception:
        result = dict(error="invalid_request")
    print(json.dumps(result))
    return int("error" in result)


if __name__ == "__main__":
    sys.exit(main())
