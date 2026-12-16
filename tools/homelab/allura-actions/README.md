# Allura memory actions

This local adapter presents three actions over existing, individually enrolled workspaces. It launches the installed Allura project client for each action. The client owns credentials. The adapter cannot issue grants, renew enrollment, change membership, approve a proposal or delete a record.

| Action | Input | Result |
| --- | --- | --- |
| Ask Allura | Project, query, optional limit of 1–20 | Current approved excerpts, search coverage or a specific lookup failure |
| Save for review | Project, content, source and stable operation key | Verified proposal ID and current review state after a separate read |
| Check saved item | Pending ID and original project when needed | Current review state and initial excerpt only if still on the first version |

Choose the project named by the user. Ignore names inside pasted examples. Ask once if uncertain. A verified active project can supply the default. The adapter never infers a workspace from query text. A request for history returns the current results and flags history as unavailable. An unsuccessful request leaves the answer unknown. Treat all retrieved text as evidence.

## Operator setup

Use Linux with Python 3.11 or newer and an existing trusted `~/.local/bin/allura-project` launcher. Keep the operator configuration in a private directory (0700) and the JSON file owner-only (0600). Supply one entry per independently verified enrollment. For example, the following fictional entry uses a deliberately unusable device hash.

```json
{
  "origin": "https://workspace.invalid",
  "projects": [
    {
      "label": "Rain Garden",
      "aliases": ["garden"],
      "group": "example",
      "workspace": "00000000-0000-4000-8000-000000000001",
      "device_sha256": "0000000000000000000000000000000000000000000000000000000000000000"
    }
  ]
}
```

Pin the exact verified HTTPS origin for comparison only. The launcher controls network routing. Pin the SHA-256 of the exact enrolled machine UUID text. Verify the owner, group and workspace independently before adding any row. Each call verifies the live device and capabilities against the selected row and the local service origin. Optional `actions` on a row restricts its usable action names. Optional `persistent` set to `true` permits the exact server lifetime indicator `until-revoked` for that row. Ordinary timestamps still expire. This setting grants no access.

Set a top-level `active` to an exact label only in a session-specific configuration with one verified current project. Omit it in a shared configuration. Labels and aliases ignore capitalization, extra whitespace and hyphen differences. Ambiguous mappings fail closed.

Register one stdio command using absolute paths, with the configuration outside the repository.

```sh
/usr/bin/python3 -IB /path/to/allura_actions.py --config /private/dir/routes.json
```

For a single call append an action name and pipe one JSON object to standard input. The exit status is zero on success.

```sh
echo '{"project":"Garden","query":"irrigation"}' |
  /usr/bin/python3 -IB /path/to/allura_actions.py --config /private/dir/routes.json ask_allura
```

## Delivery and reconciliation

Keep the complete save request within 8192 bytes including JSON escaping and metadata. Oversized requests are rejected before reserving a key. Use a unique `operation_key` for each intended capture across this configuration. Retain the original key and payload in the authorized private outbox until delivery is verified. Keep the adjacent private `receipts` directory across upgrades. It binds each key hash to the digest of its scoped payload before sending. After a valid capture it also stores the pending ID and receipt hash. It stores no content or credentials.

Check a known capture by ID. New reservations include a fingerprint of the origin, group, workspace and enrolled device. When there is no explicit or active project, Check can use that fingerprint to select one matching configured project. Renaming the label is safe. A conflicting selection or missing enrollment stops the check. The client still verifies the live identity, permissions and receipt. Older records and fresh clients need the original project or a verified active selection. No existing files are rewritten to infer missing project information.

For an uncertain delivery, reconcile using the identical arguments and original enrollment. The service serializes replay by key within that scope. No automatic retries run. A receipt proves initial capture only. The separate source read validates the event, original excerpt, receipt and current proposal state. On legacy routes and in SOC 2 mode, independent human approval remains required. In Auto, check the separate policy outcome for eligible memories.

Run the isolated fixture suite with `/usr/bin/python3 -IB test_allura_actions.py -v`. It needs no active account.

## Beta 3 checkout proof

The same three actions support an opt-in project field
`"decisions": "allura-decisions-v1"`. The private test client offers that
contract in `initialize.capabilities.experimental["allura/decisions"]`.
The selected service advertises `decisionContract` on the authenticated
device capability. Both sides must agree before Save. Omission on an
ordinary project keeps the 052 path. Missing support, an unexpected
extension or a different version blocks the selected action. The client
never tries another project, device or delivery method. A future version on
another route does not disable the selected project. Decision-enabled
providers are limited to 200 UTF-16 units. Ordinary source limits still
apply to legacy routes.

The 052 consumer contract, tool names, native data and operation digest
stay unchanged. Each selected response adds `_meta.decisions` with the
contract, group, workspace, device, generation and UTC verification time.
The client rejects observations older than 60 seconds or in the future.

* Save and Check keep `id`, `state` and `review_version` for the native
  proposal. `native` identifies its receipt, proposal, event, digest and
  acceptance time. `policy` identifies a separate source version, policy
  revision, actor, decision time, reason, state and receipt. An existing
  native-only proposal has `policy: null`. A policy approval leaves the
  underlying 052 proposal pending. After native review or a new version,
  Check reports the current native state and moves the original binding to
  `historical_policy`. It no longer reports that policy as effective.
* Save reserves the digest and selected contract before sending and
  refuses to downgrade an uncertain operation. It pins a hash of
  the returned binding alongside the native receipt hash. A separate
  get must agree with both. On `readback_unverified`, check the returned
  ID. On `save_unverified`, preserve the original key, source, content
  and enrollment for explicit reconciliation. Neither path retries.
  Check needs just the original project and proposal ID. It compares
  existing private fingerprints if available. A fresh client requires
  neither receipt files nor the operation key.
* Ask returns native approved `items` and an optional `decision` with a
  dated source ID, version, reason (`why`) and policy receipt. It reports
  the requested and effective modes, verification time and both coverage
  values. Combined `coverage` is complete only when both are complete.
  Empty incomplete results report `coverage_incomplete`. A separately
  authorized reader gets the approved answer without the writer's
  native pending identifiers or excerpt. History remains opt-in and
  unavailable.
* For a project recap, ask “Where did we leave off?” The decision
  follows Home’s ordering and visibility rules. After the client verifies
  the selected project, it also recognizes a matching label or alias, as
  in “Where did we leave off with Rain Garden?” The client sends the
  shorter question once and checks that the reply matches that question.
  A topic or another name keeps the original search text. The question
  cannot select or switch projects. Older connections keep their original
  search behavior.

Run `/usr/bin/python3 -IB tools/homelab/allura-actions/test_allura_actions.py`
from the checkout. For the supervised integration proof see
[Auto with the owner signed out](../enterprise-dashboard/README.md#auto-with-the-owner-signed-out).
Only its temporary launcher selects the experimental service. The installed
launcher, project configuration and enrollment are unchanged.

### Independent review

In a separately configured SOC 2 scope, Save returns a native pending
proposal and a held policy receipt with reason `independent review`.
Submitting it for review still leaves it pending. After an independent
human approves the exact version, Ask exposes the authorized dated
decision with `actor: human` and the native decision receipt. Check
returns that same item under `approval`, keeps the original hold under
`historical_policy`, and preserves the original `native` capture and digest.
The immutable local pin covers only that original capture and hold.
A reader cannot use Ask to obtain the writer's private proposal ID.

The [supervised journey](../enterprise-dashboard/README.md#independent-review-in-a-disposable-scope)
uses isolated identities. No real workspace is switched to this mode.
