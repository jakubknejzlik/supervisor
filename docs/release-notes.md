<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.3.0

Supervisor v0.3.0 adds Active Supervision: next actions record who must act,
whether the handoff was sent or accepted, and when to check again. A new
read-only MCP tool selects the records that need supervisory action, the
dashboard shows follow-up state, and the Supervisor skill gains side-chat,
follow-up and escalation workflows. These changes are relative to v0.2.2.

## Active Supervision

- `nextAction` accepts structured follow-up fields: `responsible`, `handoff`
  (`sentAt` with optional evidence), `acceptance` (`confirmedAt` with required
  evidence), `lastReminderAt`, `nextCheckAt` and an optional `escalation`
  policy. `upsert_record` validates them and returns `invalid_arguments` before
  any change when they are malformed. `label`, `links` and other keys stay
  extensible.
- **Sending is not acceptance.** A recorded handoff, a reminder, a delivery or a
  read receipt never confirms that the responsible party took over the work.
  Acceptance is confirmed only by `acceptance` evidence that is not just the
  handoff message, at or after the time it was sent. Otherwise acceptance is
  reported as unknown.
- **Next checks.** `nextCheckAt` is when an agent should look again. A next
  check in the past is overdue owner work; one in the future is a scheduled
  wait, and the record is not selected for timing reasons until then. These
  times are separate from the task `dueDate` and from `checkedAt`/`lastCheck`,
  which only `check_record` sets.
- **Reminder limits.** An optional per-action `nextAction.escalation.policy`
  sets the party (`human` or `agent`), channel, owner, response window
  (`responseMinutes`) and a `reminderLimit` (0–20), a `timeLimitMinutes`, or
  both. Every duration comes from that policy; there are no defaults. When the
  first limit is reached and the work is still unresolved, an agent raises one
  escalation to the configured owner. A replaced action or renewed plan starts
  fresh, so earlier escalations never apply to it. Without a policy nothing is
  escalated, and agents report the missing policy.
- **No automatic scheduling.** The server stores these values only. It never
  sends, schedules or escalates anything, reassigns work or approves a plan, and
  it starts no background checks. Reminders and escalations happen only when an
  agent runs a check within its user's mandate. An agent starts recurring checks
  only when the user explicitly asks for them.
- **Compact MCP selection.** The new read-only `list_supervision_items
  {limit?, cursor?}` tool (`supervisor:read`) returns open records that need
  supervisory action. Each item has its ID, revision, owner, responsible party,
  `kind` (`user_decision` or `owner_follow_up`) and reasons: `check_overdue`,
  `handoff_unacknowledged`, `commitment_missed` or `next_step_missing`. Pages
  are evaluated at one `asOf` instant; follow `nextCursor` until it is `null`
  and fetch details with `get_record`. It writes nothing and never sends or
  records reminders. Completed records are never selected. See
  [Records needing supervisory action](docs/mcp-contract.md#records-needing-supervisory-action).
- **Legacy records.** Existing records need no migration and are never rewritten
  on read. Records without follow-up timing have no next check, so they are
  selected only for an unacknowledged handoff, an overdue `dueDate` or a
  missing next step. Legacy `nextAction.text`, `who`, a string `nextAction` or
  `nextStep` are still used as the action and responsible party. Unreadable
  stored values count as not recorded, and keys such as `isViewer` never imply
  identity or acceptance.

## Dashboard

- Task rows and details show the next-step owner, whether the handoff was sent
  or accepted (or not recorded), the last reminder and the next check, in the
  deployment's display time zone.
- A next check in the past is marked **Follow-up overdue**, separately from the
  "On you" marker, which still comes only from `requestedFrom`. Open records
  with no next action, `nextStep` or `waitingOn` are marked **Next step
  missing**. Paused, deferred and backlog records show neither warning, and
  completed records show no follow-up. Labels are available in English and
  Czech.

## Agent skill

- The [Supervisor skill](skills/supervisor/SKILL.md) now ships three linked
  workflows in `skills/supervisor`:
  [side chat](skills/supervisor/side-chat.md) for handling one dashboard record
  (`?record=<id>`) in a focused conversation,
  [follow-up](skills/supervisor/follow-up.md) for expired plans and unconfirmed
  handoffs, and [escalation](skills/supervisor/escalation.md) for next actions
  with an escalation policy.
- Install the whole `skills/supervisor` directory from the release package, not
  only `SKILL.md`, for example as `$CODEX_HOME/skills/supervisor` for Codex. See
  [Agent skill](docs/setup.md#agent-skill).
- Follow-ups are grouped by commitment. Records that track the same plan of the
  same responsible party, including linked records, share one anchor record.
  Its revision-checked claim lets overlapping and concurrent checks send one
  follow-up per commitment. A replacement plan is recorded once, on the anchor,
  with at most one user decision. A completed plan raises no further follow-up
  or question.
- An expired plan is never executed. The only action is to ask its responsible
  party for the current state or a replacement plan. Pause and no-contact
  instructions always win.
- The follow-up and escalation workflows include dry runs with synthetic
  records and threads that never contact a live channel.

## Setup and documentation

- A new [installation and MCP onboarding guide](docs/setup.md#install-supervisor-and-connect-mcp)
  covers prerequisites, pinning a stable release, safe configuration defaults,
  deploying with the release installer, registering the canonical
  `https://<host>/mcp` connection, refreshing stale tool discovery, optional
  attachments and diagnostics.
- The export guide clarifies which paths the boundary check rejects and that it
  secret-scans every other tracked file.

## What's new for agents

After the instance reports v0.3.0, call `list_supervision_items` with
`{"limit": 50}`, follow `nextCursor` until it is `null`, and keep user decisions
(`kind: "user_decision"`) separate from owner follow-ups.

Offer: “I can check which of your tasks need a follow-up, show which handoffs
were sent but not yet accepted, and propose next checks. I won't contact
anyone until you say who and through which channel.” For example, a task whose
next action is “Review results” for “Sample reviewer”, sent at
`2026-03-10T09:00:00Z` with a next check at `2026-03-11T09:00:00Z`, is selected
as `check_overdue` and `handoff_unacknowledged` once that next check time has
passed without an acknowledgement.

Workflow changes:

- Record handoffs, acceptances, reminders and next checks in `nextAction` with
  revision-checked `upsert_record` writes, and read the record back. Each write
  replaces the whole `nextAction`; resend existing evidence you want to keep.
  Complete with `{"state":"done","nextAction":null}`.
- Never record acceptance from a sent message alone. Ask for and link the
  responsible party's acknowledgement.
- Before contacting anyone, follow the [follow-up workflow](skills/supervisor/follow-up.md):
  reread the records and the work thread, confirm the mandate, claim on the
  anchor, then send one follow-up per commitment. Use the
  [escalation workflow](skills/supervisor/escalation.md) when the action has a
  policy. Run checks only when asked or within an explicitly requested recurring
  check; the instance does not schedule them.
- On instances without `list_supervision_items` (`unknown_tool`), use the
  documented `list_records` fallback, which selects the same records.
- Treat records without follow-up timing as legacy: reconcile their text, links
  and relationships before reporting them, and do not write a "no next step"
  state just because structured fields are missing.

Upgrade requirements:

- Upgrade the instance first; see [Upgrade](#upgrade). Then refresh or reconnect
  the existing MCP connection so it discovers `list_supervision_items`. A
  connection whose tool list lacks it is stale.
- Reinstall the complete `skills/supervisor` directory from the v0.3.0 package so
  the side-chat, follow-up and escalation workflows are present.
- No configuration keys, token permissions or data migrations are added.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.

`upsert_record` now validates the structured `nextAction` keys above. Clients
that previously wrote `responsible`, `handoff`, `acceptance`, `lastReminderAt`,
`nextCheckAt` or `escalation` inside `nextAction` with other shapes must adjust
those writes. Stored records are not rewritten, and raw MCP reads return them
unchanged.
