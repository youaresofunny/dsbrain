# Company Brain

A workspace-scoped top-level orchestrator for DeepSeek Harness.

One root session becomes the Company Brain. Other root sessions in the same
workspace can ask it questions or report to it; the brain can delegate to
registered orchestrator sessions, broadcast to all of them, create new
orchestrators, and curate a shared Markdown memory. The bundle ships a
profile-wide Host plugin with 14 company tools and a `Company Brain` agent
preset.

The prioritized development plan and open decisions are in
[ROADMAP.md](ROADMAP.md).

## Quick start

1. Install this directory as a bundle (Plugins → Add plugin, or
   `plugin_manager` with `action: install_bundle` and this directory as the
   target).
2. Start a new session and choose the **Company Brain** agent preset. Send it a
   message; it calls `company_bind_brain` for its own session. An ordinary
   session can also be bound as the brain when you ask it to.
3. Populate the company:
   - In the brain session, ask it to register existing sessions
     (`company_register` with their `session_id`) or create new orchestrator
     sessions (`company_create_orchestrator`).
   - Alternatively, tell an existing session to register itself.
4. From any root session in the same workspace, ask the brain with
   `company_ask`. A registered orchestrator reports with `company_report`. The
   brain answers with `company_reply`, assigns work with `company_delegate`,
   and announces with `company_broadcast`.
5. Shared memory is Markdown under `.dsh/company-brain/memory`. The brain
   writes it; every root session in the workspace can search, list, and read
   it.

The brain is a normal chat session: talk to it directly in its conversation.
Its only special powers are the company tools and its role in the registry.

## Tools

All tools operate on the calling session's workspace and are hidden from
delegated subagents.

| Tool | Caller | Purpose |
|---|---|---|
| `company_directory` | Any root session | List the brain, orchestrators, live statuses, and optionally unregistered workspace sessions. |
| `company_bind_brain` | Any root session | Make the calling session the brain. Replacing another brain requires `replace: true`. |
| `company_register` | Any root session for itself; brain for another session | Add or update an orchestrator with a unique name and mission. |
| `company_unregister` | Any root session for itself; brain for another session | Remove an orchestrator registration. The brain may pass `archive: true` to also archive an idle orchestrator session. The session is never deleted. |
| `company_create_orchestrator` | Brain only | Create a new ordinary session in the workspace, name it, and register it as an orchestrator. The new session is blank. |
| `company_ask` | Any root session except the brain | Ask the brain a question; the brain receives a relay message and can answer with `company_reply`. |
| `company_report` | Registered orchestrator | Report progress, results, or blockers to the brain. |
| `company_reply` | Brain only | Reply directly to a session, normally the sender of an ask or report. |
| `company_delegate` | Brain only | Send a task to a registered orchestrator by name. |
| `company_broadcast` | Brain only | Send one message to every registered orchestrator and return per-target results. |
| `company_memory_search` | Any root session | Search memory with a case-insensitive all-terms text query. |
| `company_memory_list` | Any root session | List memory files with titles and sizes. |
| `company_memory_read` | Any root session | Read one memory file. |
| `company_memory_write` | Brain only | Create, append to, or replace a memory file. |

Relay messages carry the sender session id in their footer so the receiver can
reply with the right tool and `session_id`. Delivery uses a durable user
message with `source: { kind: "agent-message", form: "relay",
senderSessionId }`; the target session wakes, and the call returns after
delivery without waiting for an answer.

## Storage

State is per workspace, under the workspace root:

```text
.dsh/company-brain/
  registry.json        # brain + orchestrator registry (runtime, ignored by git)
  memory/              # shared Markdown knowledge
    decisions/
      pricing.md
    standards/
      review.md
```

- The plugin creates `.dsh/company-brain/.gitignore` with `registry.json` so the
  runtime registry is not committed by default. Memory remains visible to git
  and can be committed if the team wants versioned knowledge.
- Session identifiers are local to the DSH profile. Do not copy `registry.json`
  between machines or profiles.
- Archiving an orchestrator session through the workspace UI does not remove
  its registry entry; the brain can clean it up with `company_unregister`. A
  registered session that is archived, removed, or no longer a workspace member
  is reported as unavailable. `company_unregister` with `archive: true`
  unregisters an idle orchestrator and archives its session in one call; an
  active session is refused instead of being stopped.
- Only ordinary sessions that are members of a registered DSH workspace can
  participate. Ungrouped sessions are rejected.

## How it works

- **Host-only bundle.** `index.js` exports `name`, `inject`
  (`tools`, `sessionController`, `workspaceRegistry`, `subagents`) and `apply`.
  It imports only Node built-ins. A profile bundle linked from outside the
  profile does not get the installation's package resolver, so importing
  `@deepseek-ai/*` packages would fail at activation. Tool definitions are
  registry-ready raw JSON Schemas; validation of tool arguments is manual.
- **Root-only tools.** Tools register on the profile-wide tool layer and are
  advertised only when `ctx.subagents.rootOf(agent) === agent`. Every execute
  path re-checks root identity.
- **Per-workspace state.** The workspace containing the calling session (by
  `workspaceRegistry.list()` membership) determines the company boundary, the
  registry file, and the memory root.
- **New orchestrators.** `company_create_orchestrator` calls
  `ctx.sessionController.create({ workspaceId, agentPreset? })` and then renames
  the new session to the orchestrator name on a best-effort basis. It does not
  send a first message; the brain follows up with `company_delegate`.
- **Mutating state.** Registry and memory writes are serialized per workspace
  within the Host process. Registry and replaced memory files are written
  atomically.
- **Memory limits.** Each memory file is capped at 64 KiB. Search is
  case-insensitive, requires every whitespace-separated query term, and scores
  title matches above body matches. There is no embedding or semantic index.
- **Preset.** `Company Brain` gets its own persona, agent instructions, time
  context, read-only file reading/search, `ask_user_question`, todo tracking,
  and compaction. It does not get shell, subagent, or file-mutation tools:
  coordination goes through orchestrator sessions.
- **Display metadata.** Localized `meta.title`/`meta.description` for English
  and Russian and an original icon are included. There is no feature image or
  management UI in this version.

## Status

Smoke-tested against DeepSeek Harness 0.2.2-rc.5 on the desktop profile: the
bundle and its preset activated, a Company Brain preset session bound itself as
the brain, a created orchestrator reported back through `company_report`, a
member session asked the brain and received a `company_reply`, and memory
write, search, list, read, and archive cleanup were exercised.

## Tests

The plugin logic is tested without DSH by exercising the registered tool
definitions against a fake Host context:

```sh
node --test
```

The suite covers activation conditions, tool schemas and outputs, bind/replace
flows, registration and naming rules, orchestrator creation, archiving and
unregistering, relay message shape and delivery, broadcast partial failures,
memory permissions and path safety, size limits, and ungrouped-session
rejection.

## Limitations

- No management UI yet. The UI panel with the organization tree, statuses,
  recent reports, and a "message the brain" box is the planned next step.
- One workspace per company. Cross-workspace coordination for a single brain and
  multi-machine/team use are not supported yet.
- Any root session in the workspace can bind itself as the brain. Replacing a
  different brain requires `replace: true`, but there is no owner allowlist or
  authentication. The brain is the only role that can write memory.
- The tools are profile-wide. A profile with several workspaces can run one
  independent company per workspace.
- Messages are text only; there are no attachments, rate limits, or content
  filters.
- A newly created orchestrator starts blank and is not automatically woken.
- A brain session's conversation keeps its own history; long-lived brains rely
  on the preset's compaction and can be replaced by binding a new brain.
