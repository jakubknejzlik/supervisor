# Supervisor escalation workflow

This workflow keeps a supervised next action from silently stalling. It is part
of the [Supervisor skill](SKILL.md) and runs inside the
[follow-up workflow](follow-up.md): selection and the
[pause and no-contact](follow-up.md#pause-and-no-contact) rules are the same,
and records are grouped as described under [Commitment and anchor](#commitment-and-anchor).
When a commitment's anchor has a `nextAction.escalation.policy`, decide with
this workflow instead of the follow-up decision table.

An **escalation** asks the configured owner to decide what happens next. It
never reassigns the work, approves anything or executes a plan. The current
`responsible` party keeps the work until someone explicitly changes it.

## Policy per next action

Each supervised next action carries its own policy in `nextAction.escalation`.
The server validates these keys on `upsert_record`; see the
[MCP contract](https://github.com/{repository}/blob/v{version}/docs/mcp-contract.md).

| Key | Meaning |
| --- | --- |
| `policy.party` | `human` or `agent` |
| `policy.channel` | The channel used to contact the responsible party, for example `Email` or `Webhook` |
| `policy.owner` | `{label, principal}` of the owner who decides escalations, for example `Sample owner` |
| `policy.responseMinutes` | Response deadline after each confirmed send |
| `policy.reminderLimit` | Reminders sent before escalating (0–20) |
| `policy.timeLimitMinutes` | Time after the handoff, or after a missed checkpoint, before escalating |
| `commitment` | Shared ID when several records track the same commitment |
| `planExpiresAt` | When an approved plan expires |
| `checkpoint` | `{kind, dueAt}`: an agreed `progress` or `result` checkpoint |
| `reminders` | Confirmed reminders, each with `sentAt` and the message link |
| `attempt` | A pending or failed send with its recovery step |
| `blocker` | A blocker reported by the responsible party |
| `escalated` | The escalation raised for the current action |

A policy needs `reminderLimit`, `timeLimitMinutes` or both. With both, the first
one reached applies. All durations come from the policy. Never use a human or
email deadline for an agent or webhook, or the other way round, and never assume a
default. These times are separate from the task `dueDate`.

A next action without a policy is reported as **no escalation policy** in every
pass that selects it. This workflow sends nothing for it, schedules nothing and
never escalates it. Mandate-based follow-ups from the follow-up workflow are not
affected.

Set `nextCheckAt` to the time the handoff is due when you create the action, so
that the first pass selects it:

```json
{"tool": "upsert_record", "arguments": {"id": "sample:dns-change", "expectedRev": 0, "patch": {"name": "Apply the sample DNS change", "owner": "Sample operator", "state": "waiting", "status": "The plan to apply the sample DNS change is approved until 2026-03-10T11:00:00Z.", "nextAction": {"label": "Apply the sample DNS change", "responsible": "Sample agent", "nextCheckAt": "2026-03-10T09:00:00Z", "escalation": {"policy": {"party": "agent", "channel": "Webhook", "owner": {"label": "Sample owner", "principal": {"email": "owner@example.com"}}, "responseMinutes": 60, "reminderLimit": 2, "timeLimitMinutes": 1440}, "planExpiresAt": "2026-03-10T11:00:00Z"}}}}}
```

## Commitment and anchor

Records with the same `escalation.commitment` track one commitment; a record
without one is its own commitment. Before deciding, read **every** record of
each selected commitment, not only the due page:

1. The selected records, and their linked records from `list_task_relationships`.
2. Every record with the same explicit `commitment`, even without a relationship
   edge: read `list_records` with the narrowest prefix the mandate covers, and
   split the prefix when a result reaches `limit`.

The **anchor** is the binary-first record of the commitment that is not `done`
or `paused`, whether or not it is due itself. Decide, claim, send and escalate on
the anchor only; the other records are covered by it and are not written. A
pass in which only siblings are due therefore still waits on the anchor's
`nextCheckAt`, and it does not promote a sibling to send again. Everything the
decision needs is in the stored records, so a restarted process decides the same.
A different `commitment` is decided on its own, even for the same responsible
party.

A replacement plan does not move the anchor. It is
[recorded on the anchor only](#replacement-plan) and keeps `commitment`; the
other records may still hold the original plan and stay covered by the anchor.

## Decide

Per commitment, at the pass time `asOf`:

1. Run the [checks before any action](follow-up.md#before-any-action) and
   reread the anchor with `get_record`.
2. **Reread the authoritative evidence** before every send or escalation. That
   means the work thread, and for an infrastructure plan the live state that
   shows whether the intended change has already happened. If it cannot be read,
   send nothing, report the missing source and recheck one hour later.
3. Apply the first matching row.

| Situation | Action |
| --- | --- |
| `state` is `done` | Nothing. Completed actions raise no alerts. |
| `state` is `paused` | Nothing: no contact, no escalation. |
| The intended change or result is already in place | [Reconcile](#reconcile-with-evidence). Send nothing. |
| The responsible party sent a replacement plan after the handoff | [Record it on the anchor](#replacement-plan), unless a record of the commitment already links it. Send nothing. |
| The anchor holds the replacement plan's user decision (`nextAction.request`) | Nothing until the user decides. Report it as waiting on the user. |
| No policy | Report "no escalation policy". Send and write nothing. |
| The responsible party reported a new blocker | [Record it](#blockers); escalate if only the owner can decide. |
| A new acknowledgement | Record `acceptance` with its link. Drop `attempt`. Set `nextCheckAt` to the checkpoint, or clear it. |
| `attempt.outcome` is `pending` and that message is in the thread | Record the send as confirmed. |
| `escalated.key` equals the current key | Nothing. The owner decides. |
| `nextCheckAt` is after `asOf` | Nothing. |
| A no-contact window is active | Send nothing. Set `nextCheckAt` to its end and note it in `status`. |
| No confirmed handoff yet | [Send](#send-and-record) the handoff. |
| No response, and the reminder or time limit is reached | [Escalate](#escalate-once). |
| No response, and the response window has ended | Send a reminder. If `planExpiresAt` has passed, ask for a fresh plan instead. |
| Acknowledged or blocked, checkpoint met | Nothing. |
| Acknowledged or blocked, checkpoint missed | Send a checkpoint follow-up (a fresh-plan request if `planExpiresAt` has passed), or escalate when the limit is reached. Both kinds sent after the missed checkpoint count toward the reminder limit. |

The **key** of an action is its `commitment` (or record ID), `label`,
`responsible` and `planExpiresAt`. A replaced action, responsible party or
renewed plan has a new key and its own policy, so earlier escalations and
reminders never apply to it.

**Acknowledgement is not resolution.** It stops reminders about non-response,
but a missed agreed checkpoint still triggers a follow-up. Without a checkpoint,
nothing more is chased until one is agreed.

**Contact must be authorized and the channel available.** If the mandate does
not cover contacting the responsible party through `policy.channel`, or that
channel is unavailable, send nothing. Write the blocker in `status`, for example
"Reminder to Sample agent due; Webhook is unavailable", and set `nextCheckAt`
to a review time: `responseMinutes` later when not authorized, one hour later
when the channel is unavailable.

## Send and record

A handoff or reminder that is due is **sent**, not recommended. A note such as
"waiting on the responsible party; contact them next", a dashboard update or a
report line is not a handoff. When contact is due and authorized, call the
channel's messaging tool in the same pass:

1. **Claim** on the anchor with its `expectedRev`. Write `escalation.attempt`
   with `kind`, `startedAt: asOf`, `outcome: "pending"` and a recovery step, and
   set `nextCheckAt` one hour later. On `rev_conflict`, send nothing; reread and
   decide again.
2. **Send** one message through `policy.channel`. Name the action and its
   records. For an expired plan, ask for the current state or a fresh plan;
   never ask to apply it.
3. **Record the outcome:**
   - **Confirmed** (the channel returned a message reference): drop `attempt`.
     For a handoff, write `handoff: {sentAt, evidence: [message]}`. For a
     reminder, append `{kind, sentAt, evidence}` to `reminders` and set
     `lastReminderAt`. Set `nextCheckAt` to `sentAt + responseMinutes`, or to
     the time limit if that is earlier. Only now does a response clock start
     or a reminder count.
   - **Failed**: set `attempt.outcome` to `failed` with a specific recovery step,
     for example "Webhook rejected the reminder (HTTP 503); resend at the next
     check once Webhook accepts messages, or ask the owner for another
     channel". Recheck one hour later.
   - **Unknown** (timeout, no reference): keep `pending` with the recovery step
     "Delivery unconfirmed; reread the thread for this message before sending
     again", and recheck one hour later.

A failed or unconfirmed send never starts a response clock and never counts as
a reminder. Reconcile a `pending` attempt as described under
[ambiguous outcomes](follow-up.md#ambiguous-outcomes) before sending again.

Example of a confirmed follow-up after the plan expired, asking for a fresh plan:

```json
{"tool": "upsert_record", "arguments": {"id": "sample:dns-change", "expectedRev": 6, "patch": {"status": "The plan expired at 2026-03-10T11:00:00Z; asked Sample agent for a fresh plan at 2026-03-10T11:00:00Z.", "nextAction": {"label": "Apply the sample DNS change", "responsible": "Sample agent", "handoff": {"sentAt": "2026-03-10T09:00:00Z", "evidence": [{"label": "Handoff", "url": "https://example.com/hooks/dns/1"}]}, "lastReminderAt": "2026-03-10T11:00:00Z", "nextCheckAt": "2026-03-10T12:00:00Z", "escalation": {"policy": {"party": "agent", "channel": "Webhook", "owner": {"label": "Sample owner", "principal": {"email": "owner@example.com"}}, "responseMinutes": 60, "reminderLimit": 2, "timeLimitMinutes": 1440}, "planExpiresAt": "2026-03-10T11:00:00Z", "reminders": [{"kind": "reminder", "sentAt": "2026-03-10T10:00:00Z", "evidence": [{"label": "Reminder", "url": "https://example.com/hooks/dns/2"}]}, {"kind": "replan", "sentAt": "2026-03-10T11:00:00Z", "evidence": [{"label": "Reminder", "url": "https://example.com/hooks/dns/3"}]}]}}}}}
```

## Blockers

When the responsible party reports a blocker, write `escalation.blocker` with
`reportedAt`, `reason`, the message link and, if given, `nextStep`. Write the
reason and next step in `status`, drop `attempt`, and set `nextCheckAt` to the
checkpoint or clear it. A blocker counts as a response, so reminders about
non-response stop. If resolving it needs a decision only the owner can
make, write that question as `blocker.decision` and
[escalate](#escalate-once) with it, in the same write.

## Replacement plan

When the responsible party sends a replacement plan after the handoff, record
it once per commitment, on the anchor only, with its `expectedRev`. If any
record of the commitment or linked to it, including a completed one, already
links the plan message, it is recorded: write nothing and ask nothing.

- Write the plan as a new `nextAction` with its own `label` and `responsible`.
  Keep `escalation.commitment` and drop the rest of the old escalation state; a
  supervised plan gets its own `policy` and `planExpiresAt`. Retire the old
  escalation's request in the same write, as under
  [Reconcile with evidence](#reconcile-with-evidence). Add the plan message to
  `links`.
- When the plan needs a user choice, ask it once, in this write. Add the user's
  verified principal to `requestedFrom` unless it is already there, and write
  the question in `waitingOn`, after the text of any other outstanding request.
  Record what you added in `nextAction.request`: `requested` (the principal, or
  `null` if it was already asked), `waitingOn` (the text you wrote) and
  `priorWaitingOn` (the text before, or `null`). Keep every other request.
- Never write the plan or the question on the other records. They keep the
  original plan and are covered by the anchor: no reminder, fresh-plan request,
  question or escalation for it.

On `rev_conflict`, reread. If the anchor now links the plan, the other pass
recorded it; do nothing. `request` is an additional `nextAction` key; the server
stores it unchanged.

```json
{"tool": "upsert_record", "arguments": {"id": "sample:plan-1", "expectedRev": 3, "patch": {"status": "Sample agent sent a replacement plan at 2026-03-10T11:30:00Z; waiting on the user's choice.", "requestedFrom": [{"email": "reviewer@example.com"}, {"email": "user@example.com"}], "waitingOn": "Sample reviewer: confirm the sample budget; User: choose the sample apply window", "links": {"plan": [{"label": "Replacement plan", "url": "https://example.com/hooks/plan/reply"}]}, "nextAction": {"label": "Choose the sample apply window: 2026-03-11 or 2026-03-12", "responsible": "User", "request": {"requested": {"email": "user@example.com"}, "waitingOn": "Sample reviewer: confirm the sample budget; User: choose the sample apply window", "priorWaitingOn": "Sample reviewer: confirm the sample budget"}, "escalation": {"commitment": "sample-plan"}}}}}
```

When the result is in place, [reconcile](#reconcile-with-evidence) the anchor:
the decision's request is retired and unrelated requests stay. A record of the
commitment that still holds the original plan is reconciled from the same
evidence once it becomes the anchor; it is never contacted or asked.

## Escalate once

When the limit is reached and the work is still unresolved, raise exactly one
escalation for the current key, on the anchor, with its `expectedRev`:

- `escalation.escalated`: `key`, `at`, `why` (`reminder_limit`, `time_limit` or
  `blocker`), the concrete `decision` needed and the request fields below.
- Ask the owner without dropping other requests. Add `policy.owner.principal`
  to `requestedFrom` unless it is already there, and append "owner label:
  decide how to proceed with \"label\"" to any existing `waitingOn`. Record in
  `escalated` what you added: `requested` (the principal, or `null` if it was
  already asked), `waitingOn` (the text you wrote) and `priorWaitingOn` (the
  text before, or `null`).
- In `status`, say who owns the work, what was tried (the handoff and each
  reminder, with times and links) and the evidence you read.
- Keep `responsible`, `state`, the handoff and every approval unchanged. Drop
  `attempt` and clear `nextCheckAt`.

On `rev_conflict`, reread. If `escalated.key` now matches, the other pass raised
it; do nothing. Repeated or concurrent checks and linked records with the same
`commitment` therefore produce one escalation. The other records of the
commitment are reported as covered by the anchor and are not written.

```json
{"tool": "upsert_record", "arguments": {"id": "sample:dns-change", "expectedRev": 7, "patch": {"status": "Escalated to Sample owner (reminder_limit): Sample agent owns the work. Tried: handoff 2026-03-10T09:00:00Z https://example.com/hooks/dns/1; reminder 2026-03-10T10:00:00Z https://example.com/hooks/dns/2; replan 2026-03-10T11:00:00Z https://example.com/hooks/dns/3.", "waitingOn": "Sample owner: decide how to proceed with \"Apply the sample DNS change\"", "requestedFrom": [{"email": "owner@example.com"}], "nextAction": {"label": "Apply the sample DNS change", "responsible": "Sample agent", "handoff": {"sentAt": "2026-03-10T09:00:00Z", "evidence": [{"label": "Handoff", "url": "https://example.com/hooks/dns/1"}]}, "lastReminderAt": "2026-03-10T11:00:00Z", "nextCheckAt": null, "escalation": {"policy": {"party": "agent", "channel": "Webhook", "owner": {"label": "Sample owner", "principal": {"email": "owner@example.com"}}, "responseMinutes": 60, "reminderLimit": 2, "timeLimitMinutes": 1440}, "planExpiresAt": "2026-03-10T11:00:00Z", "reminders": [{"kind": "reminder", "sentAt": "2026-03-10T10:00:00Z", "evidence": [{"label": "Reminder", "url": "https://example.com/hooks/dns/2"}]}, {"kind": "replan", "sentAt": "2026-03-10T11:00:00Z", "evidence": [{"label": "Reminder", "url": "https://example.com/hooks/dns/3"}]}], "escalated": {"key": "[\"sample:dns-change\",\"Apply the sample DNS change\",\"Sample agent\",\"2026-03-10T11:00:00Z\"]", "at": "2026-03-10T12:00:00Z", "why": "reminder_limit", "decision": "Decide how to proceed with \"Apply the sample DNS change\" (Sample agent): no response since the handoff at 2026-03-10T09:00:00Z; 2 reminder(s) sent. Options: keep waiting with a new deadline, change the responsible party, or stop the action.", "requested": {"email": "owner@example.com"}, "waitingOn": "Sample owner: decide how to proceed with \"Apply the sample DNS change\"", "priorWaitingOn": null}}}}}}
```

## Reconcile with evidence

Before reminding about or escalating an expired plan, check whether its
intended change already happened. If it did, record the evidence and complete
the action: `nextAction: null`, the evidence link in `links` and a short
`status`. Send nothing and raise no escalation.

If the action was escalated or asked a user decision, **retire that request**
in the same write: remove `escalated.requested` (or `nextAction.request.requested`)
from `requestedFrom`, and if `waitingOn` is still the `waitingOn` it wrote, set it
back to its `priorWaitingOn`. Keep every
other request and question. Set `state: "done"` only when no request remains in
`requestedFrom`; otherwise keep the state, so the remaining question stays
visible to whoever it was asked of, and name it in `status`. The audit trail
keeps the earlier revisions; never delete them.

**Never reuse an expired approval and never apply an expired plan.** If the
change did not happen, follow up with the current responsible party for a fresh
plan, if contact is authorized. The fresh plan is a new next action with its own
`label`, `planExpiresAt` and policy. Write it on the anchor only, without the old
`escalation` state except `commitment` (see [Replacement plan](#replacement-plan)). If the old action was escalated, retire its request in the same write,
as above, unless the owner still has to decide something.

## Report

Add these to the follow-up report: sends with their message links, failed or
unconfirmed sends with their recovery steps, records without an escalation
policy, blockers, replacement plans recorded (with the one user decision each
asked), escalations raised (one per key, naming the owner, the
responsible party, what was tried and the decision) and reconciled records.

## Dry run

Use synthetic records, a mock sender and a fixed clock only. Never contact a live
channel and never execute a plan. The mock sender returns a message reference,
a failure or no result, so that confirmed, failed and unconfirmed sends can all
be exercised.
