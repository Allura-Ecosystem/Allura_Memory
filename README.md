<p align="center">
  <img src="public/readme/allura-header.png" width="760" alt="Allura — Memory that shows its work">
</p>

# Allura Memory

**Shared memory for teams and their AI assistants.**

Your support handbook changes the return window from 14 days to 30. Both numbers are still in the chat history. Which one should an assistant give the next customer?

Allura gives your team a shared record of the decision. A teammate saves the source, a second person checks the exact wording, and assistants with permission to search that workspace can look up the approved version in a fresh conversation. You host Allura on systems you control.

[See the answer after review](#the-answer-in-a-fresh-chat) · [Developer setup](#for-developers) · [Project status](#project-status)

![Allura Memories dashboard with the updated 30-day return window open and marked Pending](public/readme/dashboard-memory.png)

*In this sample support workspace, the old and new return windows appear together. The new note is marked Pending. A reviewer must approve it before assistants can find it as approved knowledge.*

<a id="why-use-it"></a>

## Why choose Allura?

Choose Allura when several people or assistants need to use the same decision and someone needs to stand behind the answer. Chat history can tell you what someone said. A tool permission can tell you what an agent may do. With Allura, you can also see **which wording your team approved for reuse, what source supports it, and where that approval applies.**

![Allura review queue showing the proposed return window, the full source note, and the reviewer’s reason for approval](public/readme/dashboard-review.png)

*The reviewer compares the proposed wording with the support handbook before deciding whether to approve it.*

### The answer in a fresh chat

Once an independent reviewer approves the change, an assistant with permission to search this workspace can use it. Here’s an illustrative exchange using the fictional support policy shown above.

> **Customer:** How long do I have to send an unused item back?
>
> **Assistant:** You can return an unused item within 30 days of delivery. Include your order number with the request.
>
> **Source:** “Updated return window,” support handbook · **Review state:** Approved

[Watch the 60-second walkthrough](https://github.com/Allura-Ecosystem/Allura-ecosystem/blob/main/docs/return-policy-walkthrough.md) to see the reviewer approve the correction, an authorized user find the 30-day policy, and the Memory Map show the earlier 14-day version.

In the December 1, 2026 local beta pilot, a contributor submitted a note, a separate reviewer approved its wording, and an authorized assistant retrieved that version in a fresh chat. A device with capture-only access could still inspect its own notes and was denied access to approved search. The two screenshots above use fictional data in the dashboard components from that pilot.

## How it works

<p align="center">
  <img src="public/readme/allura-memory-flow.png" width="640" alt="How a support team moves from a 14-day return policy to an approved 30-day answer. The four steps are described below.">
</p>

1. **Save the source.** A teammate saves the handbook update as evidence. The proposed 30-day rule is pending review.
2. **Review the wording.** A second, authorized person checks the proposal against the handbook. They can approve it, reject it, or ask for more evidence. Only approval makes the new wording available in approved search.
3. **Find the approved answer.** An assistant with workspace search access can find the current rule in a fresh conversation. It covers unused items within 30 days of delivery.
4. **Keep the history.** The Memory Map can show the earlier 14-day version and the approved correction that replaced it.

## What you can do

These features exist in the local rebuild. They are not a claim of a finished hosted release.

| Feature | What it helps you do |
| --- | --- |
| Shared memory | Save evidence and find approved knowledge without mixing the two. |
| Human review | Check sources before a proposed change becomes approved knowledge. |
| Web dashboard | Search, inspect records, review changes, and manage allowed settings. |
| Interactive Memory Map | Explore saved links between versions and sources, with a list view on phones. |
| AI connections | Use a TypeScript SDK, command-line tool, or MCP connection. MCP is a shared way for AI tools to use services. |
| Device access | Enroll and revoke scoped devices; the persistent client uses a Linux secure store. |
| Optional Bumblebee integration | Inspect an approved software source and review inventory evidence. It does not run fixes or enforce policy. |
| Memory experiments | Try changes in a temporary working copy. Selected changes still need the normal human review. |

## For developers

The current implementation lives in [`foundation/`](foundation/). It uses TypeScript, Bun, PostgreSQL, and RuVector. Packages are private development builds, not published npm releases.

### Start with a source checkout

Start from `main` and follow the [development guide](DEVELOPMENT.md) for the code map, PostgreSQL workflow, and pull request checks.

**Toolchain:** Git, **Bun 1.3.14**, and **Node.js 24.19.0**. The project checks these exact runtime versions. Linux is the tested platform for the packaged runtime and secure-store client. Some unit tests use Linux Secret Service, `secret-tool`, GNOME Keyring, D-Bus, and `flock`; see the [client prerequisites](foundation/consumer-package/README.md#persistent-linux-device-sdk).

Clone the source and enter the foundation directory.

```bash
git clone --branch main https://github.com/Allura-Ecosystem/Allura_Memory.git
cd Allura_Memory/foundation
bun run install:frozen
bun run check
```

Already have the repository? Run the last two commands from its `foundation/` directory.

`install:frozen` installs the locked dependencies without package lifecycle scripts. `check` runs unit tests, TypeScript checks, and linting. These commands validate code; they do not start the app.

### Run the full local checks

```bash
bun run check:all
```

This adds database and browser integration tests. See the [PostgreSQL test prerequisites](DEVELOPMENT.md#postgresql) before running the full lane. Read the [database test harness](foundation/scripts/test-db.ts) before running it. Use an isolated development environment, not a live database. A passing run is not production approval.

### Run the service or connect an AI tool

- **Host an isolated instance:** follow the [core setup guide](foundation/core-package/README.md). It covers packaging prerequisites, a new empty database, model files, identity setup, and startup. There is no one-command production install.
- **Connect a client:** use the [SDK, CLI, and MCP guide](foundation/consumer-package/README.md). Supply your own approved endpoint and credentials. Installing a package does not grant access.
- **Open the dashboard:** use `/dashboard` on your configured instance after identity and workspace access are set up. Opening the page alone does not grant memory access.

Keep secrets out of source files, command arguments, and logs. Do not use sample test identities or test keys in a live system.

### How the parts fit

```text
People → Web dashboard       AI tools → SDK / CLI / MCP
             │                            │
             └──────── Allura services ────┘
                    Identity + access checks
                    Capture · Review · Search
                              │
                  PostgreSQL: records + history
                  RuVector: derived search index
```

PostgreSQL holds the lasting records, review state, and version history. RuVector helps with retrieval; its index cannot approve a fact or grant access. Neo4j is not part of the rebuild.

## Project status

The local rebuild includes the core service, clients, dashboard, optional modules, and memory experiments. Automated tests have exercised these features with isolated data and test identities.

**Still open before release:** hosted setup, real-user and accessibility checks, operational recovery checks, and separately approved transfers to outside systems. An earlier backup-restore test failure has not been explained, even though later runs passed. Better error reporting is now in place.

Local completion is not the same as a published release. There is no production-readiness or compliance claim. The roadmap also includes deferred work that is not shipped.

## Find your way around

| Path | What is there |
| --- | --- |
| [`foundation/src/`](foundation/src/) | Memory services, access rules, and runtime code |
| [`foundation/ui/`](foundation/ui/) | The current web dashboard |
| [`foundation/tests/`](foundation/tests/) | Unit, database, client, and browser tests |
| [`foundation/migrations/`](foundation/migrations/) | Numbered PostgreSQL schema, permission, and feature migrations |
| [`DEVELOPMENT.md`](DEVELOPMENT.md) | Contributor setup, code map, and review checks |
| [`foundation/core-package/`](foundation/core-package/) | Packaged runtime guide and metadata |
| [`foundation/consumer-package/`](foundation/consumer-package/) | SDK, CLI, and MCP package guide |
| [`_bmad-output/planning-artifacts/architecture.md`](_bmad-output/planning-artifacts/architecture.md) | Rebuild architecture and technical rules |
| [`_bmad-output/planning-artifacts/epics.md`](_bmad-output/planning-artifacts/epics.md) | Planned scope and acceptance criteria |

Older designs and previews remain in the repository. They are references, not proof that a feature is available in the current runtime.

## Contributing

Start with a small, scoped change. Add tests for changed behavior, run the relevant checks, and explain any setup needs. Keep access rules and review steps intact. Do not include private data or credentials in issues or pull requests.

## License

This source tree does not include a root license file. Public visibility does not grant permission to reuse or distribute it. Obtain the project owner's terms before doing so; dependencies and brand assets have their own terms.
