# Company Brain roadmap

Status as of 2026-12-15. This is the prioritized development plan for the
`dsbrain` repository, which implements the Company Brain bundle for DeepSeek
Harness. Current behavior and limitations are documented in the
[README](README.md).

## At a glance

| Milestone | Status | Relative size | Outcome |
|---|---|---|---|
| v0.1 — core and memory | Done | — | A working Company Brain session, registry, company tools, shared Markdown memory, and tests |
| 1 — UI panel | Next | Large | Organization tree, live statuses, recent reports, and a message-the-brain box available from any session |
| 2 — Brain onboarding | Next | Medium | Create a bound Company Brain session or select an existing session in one action |
| 3 — Public release | Planned | Medium | Installable package, CI, preview asset, documentation, catalogs |
| 4 — Post-v1 | Later | Extra large | Team-scale permissions, cross-workspace use, memory improvements |

Relative sizes are ordering aids, not time estimates. Milestones 1 and 2 can
share the same host data/service layer; the UI can ship its empty states before
the final onboarding flow lands.

## Principles

- **The workspace is the company boundary.** Every read and write resolves the
  calling session's workspace server-side.
- **The session log stays the source of truth.** Where plugin state can be
  derived from durable session events, it should be; plugin-owned files hold
  configuration and curated knowledge.
- **The brain is an ordinary root session.** Orchestrators are also ordinary
  root sessions. Subagents keep their normal subagent communication channel.
- **Agent tools remain root-only.** The profile-wide tools are hidden from
  delegated subagents and re-check root identity on execution.
- **UI actions reuse host rules.** The client never reimplements membership,
  role, or delivery rules; it calls the same host logic the tools use.
- **Verify in a live DSH profile.** Unit tests are necessary but not sufficient
  for UI and session behavior; each milestone ends with a live check.

## v0.1 — done

- Workspace-scoped company boundary with a per-workspace registry under
  `.dsh/company-brain/registry.json` and Markdown memory under
  `.dsh/company-brain/memory/`.
- Fourteen host tools in [index.js](index.js): directory, brain binding,
  orchestrator registration and creation, ask, report, reply, delegate,
  broadcast, unregister (with optional archive), and memory search/list/read/
  write.
- A `Company Brain` agent preset in [cordis.patch.yml](cordis.patch.yml) with a
  role persona, read-only workspace inspection, user questions, todo tracking,
  and compaction.
- Root-only tool visibility and execution checks; ungrouped and archived
  sessions are rejected or filtered.
- Shared memory with per-file size limits, path confinement, advisory text
  search, and brain-only writes.
- Unit coverage in [test/plugin.test.js](test/plugin.test.js) (9 tests),
  smoke-tested live against DSH 0.2.2-rc.5.
- Initial public repository with README, MIT license, localization, an original
  icon, and an active profile install.

Known gaps at v0.1:

- No management UI.
- Brain setup is manual: create a session with the `Company Brain` preset and
  send a message so it can bind itself.
- Reports are durable session messages, but there is no report feed or index
  for a UI to read.
- The package is still `@local/dsh-company-brain`, `private: true`, with no
  public release, CI, or feature image.
- The plugin-manager card and icon have not been visually verified in the Web
  UI; the icon was rendered and checked outside DSH.

## Milestone 1 — Company Brain UI panel

### Goal

Make the organization visible and reachable from any session in the workspace
without asking the brain to list itself.

### Scope

**Host data and actions**

- A Host API or projection for the organization: the bound brain, registered
  orchestrators, live `running`/`idle` status, titles, missions, availability,
  and optionally unregistered workspace sessions.
- A recent-reports feed for the current brain.
- A "message the brain" action that the human can trigger from the current
  session, delivered with correct attribution and wake behavior.
- Server-side workspace validation, reuse of the existing registry and
  membership rules, and error shapes suitable for the client.

**Report history**

Reports are currently durable relay messages in the brain session's log; they
are not indexed as reports. Before rendering "last reports", the project must
choose a representation:

- Derive the feed from the brain session's durable event log with a DSH
  projection or Host read model; this follows the source-of-truth principle.
- Or record a small plugin-owned report ledger/projection if a log-derived feed
  cannot identify reports reliably.

The implementation must make report identification robust enough to distinguish
reports from ordinary asks and replies, and it must define what happens to the
feed when the brain session is replaced.

**Client panel**

- Decide placement: likely a workspace-level or right-sidebar panel available
  from any session; inspect the installed DSH Client Slots before committing.
- Brain card with title, session id, status, and an "open brain" action.
- Organization rows for orchestrators with name, mission, status, and session
  title.
- Recent reports with sender, time, and a short excerpt; a way to open the full
  conversation.
- A message input for the human that sends to the brain; clear disabled and
  empty states when no brain is bound.
- English and Russian strings, DSH theme tokens, light/dark support, and
  responsive behavior; match existing host UI patterns rather than embedding a
  separate web page.

**Verification**

- Host tests for membership, organization shaping, report ordering, message
  delivery, and error cases.
- Live checks in DSH: statuses update, a new report appears, a message wakes the
  brain, no data leaks across workspaces, and the panel is usable at the
  supported sizes.
- A visual check of the installed plugin card, panel, and icon in light and
  dark themes.

### Acceptance criteria

- From any root session in the workspace, the panel shows the correct brain and
  orchestrators and their live status.
- The last reports shown belong to this workspace's brain and update after a new
  report.
- A message entered in the panel is delivered to the brain and wakes it; the
  sender and originating session are attributable.
- A workspace without a brain gets a clear empty state.
- The panel works in English and Russian and in both themes.

### Risks and open questions

- The final UI slot and whether the panel is scoped to the workspace or to the
  current session.
- How reports are identified from relay messages without brittle text parsing.
- Whether report history should survive replacing the brain session.
- Human-message attribution: a message sent from another session must not
  masquerade as an agent tool call or lose its originating session.
- Client API stability and live update mechanics.

## Milestone 2 — Brain onboarding and lifecycle

### Goal

Remove the manual preset/bind dance and make the brain's lifecycle explicit.

### Scope

- A "start Company Brain" host operation and UI action that creates an ordinary
  session with the `Company Brain` preset, optionally titles it, binds it for
  the current workspace, and opens it.
- A "use an existing session" path with confirmation; replacing a different
  brain requires explicit confirmation.
- Lifecycle handling: bind, replace, and (where appropriate) release or retire a
  brain. Existing session ids, state, and memory must remain consistent.
- Reuse the existing registry and binding checks; do not create a second source
  of truth.
- Update the preset persona and README to describe the one-action path and the
  manual fallback.

### Acceptance criteria

- In a workspace with the plugin, one action produces a bound Company Brain
  session without requiring the user to choose a preset manually.
- An existing workspace session can be selected as the brain after confirmation.
- Repeating the start action does not silently create duplicate or half-bound
  brains.
- The panel's empty state and the README point to the same supported flow.

### Risks and open questions

- Session creation and navigation APIs in the Host/Client layers.
- What happens to a newly created session if preset activation or binding fails;
  failed attempts should be visible and recoverable.
- Whether replacing a brain should be available to agent tools as well as the
  human UI, or only through an explicit user action.
- Interaction with archived sessions and workspaces that have no selectable
  session.

## Milestone 3 — Public release and distribution

### Goal

Turn the repository into a plugin other people can install and trust.

### Scope

- **Identity:** choose the public product/package name, check npm and DSH
  ecosystem availability, replace `@local/dsh-company-brain`, remove
  `private: true`, and add repository/homepage/bugs/keywords/author metadata and
  an explicit supported DSH version.
- **Packaging:** include `ROADMAP.md` and the README in the published files; run
  `npm pack` and inspect the file list.
- **Docs:** README installation from GitHub/npm, quick start using the supported
  onboarding path, roadmap link, and a demo asset (screenshots or a short GIF).
- **Plugin detail presentation:** add a `docs/DETAIL.md` feature image and
  localized detail paths if useful; visually verify the bundle card, plugin row,
  icon, and detail page in English/Russian and light/dark themes.
- **CI and releases:** a GitHub Actions workflow running the unit tests on the
  supported Node versions, a documented release checklist, a version tag, and
  npm publication.
- **Distribution:** submit to community DSH plugin catalogs and relevant plugin
  indexes; write a short technical article or demo post explaining the
  architecture and the workspace-scoped design.

### Acceptance criteria

- A fresh DSH profile can install the released package and activate both the
  Host plugin and the preset.
- CI is green and the packed file list contains every runtime, locale, icon,
  README, license, and roadmap resource.
- The plugin card, icon, and detail page render correctly in the verified
  languages and themes.
- At least one community catalog lists the plugin; the article/demo links to
  the repository and installation instructions.

### Risks and open questions

- Naming conflicts and package ownership.
- DSH version compatibility and API drift between releases.
- Maintenance expectations for issues, releases, and future DSH upgrades.
- Whether to publish a pre-UI release (`0.x`) or wait for the UI milestone.

## Milestone 4 — Post-v1

These items are documented for direction, not committed to the first public
release.

- **Workspace scope:** a single brain across multiple workspaces, with explicit
  addressing and permission rules.
- **Team scale:** multi-user access, allowlists, per-role permissions, audit
  history, and a deliberate policy for who can bind/replace the brain.
- **Reports and observability:** durable report history/analytics, status
  history, and possibly time/cost summaries for orchestrated work.
- **Memory:** semantic or hybrid search, version history, memory editing and
  deletion UI, conflict handling, and migration to a DSH storage domain if that
  proves a better fit than workspace files.
- **Organization depth:** multi-level orchestrator hierarchies, automatic
  discovery/registration of existing sessions, automatic wake/briefing of new
  orchestrators, and visibility into worker-level work.
- **Integrations:** attachments, notifications (for example Telegram/Slack), and
  scheduling or check-ins.
- **Robustness:** end-to-end tests covering real Host/Client boundaries, DSH
  upgrade tests, and migration notes.

## Open decisions

1. **Naming:** keep "Company Brain" as the product name and decide how it relates
   to the `dsbrain` repository and the public package name.
2. **UI surface:** which Client slot the panel should use and whether it is
   workspace-scoped or session-scoped.
3. **Report feed:** derive it from the brain session log or introduce a durable
   report ledger; decide retention and behavior across brain replacement.
4. **Human message semantics:** how a "message the brain" action is represented
   as a durable user message and how the originating session is attributed.
5. **Permissions:** whether any root agent may still bind/replace the brain, or
   whether replacement becomes a human-only UI action with an agent-facing
   fallback.
6. **Storage:** whether registry and future report state remain workspace files
   or move to a DSH storage facility; memory stays Markdown unless a later design
   changes it.
7. **Packaging:** target DSH version range, release versioning, and whether a
   preview/detail image is part of the first release.

## Definition of done for v1

- The UI panel is available from any session in a workspace and shows the
  organization, live statuses, recent reports, and a working message-the-brain
  action.
- Brain onboarding works from the UI, and the manual path remains documented as
  a fallback.
- The package is installable from its public distribution channel, the plugin
  card/icon/detail page are verified, and CI runs the test suite.
- Unit tests and live DSH checks cover the supported flows; the README and this
  roadmap describe the released behavior and remaining limitations.

## Out of scope for v1

- Cross-workspace or multi-machine company brains.
- User accounts, per-role permissions, and allowlists.
- Attachments, rate limiting, content filtering, and automatic orchestrator
  wake-up.
- Semantic memory search and UI-based memory editing.
- Deep multi-level orchestrator hierarchy.

## Suggested next actions

1. Inspect the installed DSH Client Slots and Host/Client remote patterns for the
   panel.
2. Add the Host organization/report/message API and tests; decide the report
   feed representation while doing so.
3. Build the panel and verify its empty and populated states in DSH.
4. Add one-action brain onboarding and wire it into the panel's empty state.
5. Prepare the public package identity, CI, preview, and release checklist.
