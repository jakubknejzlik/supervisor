# Supervisor follow-up workflow

This is the shared workflow for following up on expired plans and unconfirmed
handoffs. It is part of the [Supervisor skill](SKILL.md). Parent conversations,
[side chats](side-chat.md) and explicitly requested recurring checks use the same
procedure, so overlapping runs produce one follow-up per commitment.

A **plan** is the concrete action in a record's `nextAction`, held by its
`responsible` party, with a `nextCheckAt` or `dueDate` by which progress should be
visible. A plan has **expired** when that time has passed without confirmed
acceptance or a newer plan. A **commitment** is one plan by one responsible party;
several records can track the same commitment.

This workflow does not grant new permissions, start automations or change
infrastructure. Start a recurring check only when the current request asks for one.

## Before any action

Run these checks in every pass, before sending anything or writing a record:

1. **Current record.** Read every record you act on with `get_record` in this
   pass and use its current `rev`. Never act on a list item, an earlier pass or a
   summary alone.
2. **Current evidence.** Read the deciding source of the commitment, normally the
   work thread linked in `nextAction.handoff.evidence`: newer replies,
   acknowledgements, replacement plans and reminders already sent by anyone. If
   the source cannot be read, send nothing, say which source is missing and
   schedule a recheck.
3. **Authorization.** Confirm that the user's mandate covers contacting this
   responsible party through this channel and that the Supervisor connection has
   `supervisor:write`. A pause or no-contact instruction always wins (see
   [Pause and no-contact](#pause-and-no-contact)).

**Never execute an expired plan.** Do not carry out, relay as approved or
announce as running any step of a plan whose time has passed. The only action on
an expired plan is a follow-up with its responsible party that asks for the
current state or a replacement plan, followed by a scheduled recheck.

## Select records

When the connected server lists `list_supervision_items`, use it. Call it
without a cursor, then follow `nextCursor` until it is `null`; every page is
evaluated at the first page's `asOf`. Use `asOf` as the time of this pass.

```json
{"tool": "list_supervision_items", "arguments": {"limit": 50}}
```

### Compatible fallback

Older instances do not list `list_supervision_items`, and calling it returns
`unknown_tool`. Then fix one `asOf` for the pass and read records with
`list_records`, using the narrowest prefix the mandate covers. A result that
reaches `limit` is not a full snapshot: split the prefix and read again.

```json
{"tool": "list_records", "arguments": {"limit": 500}}
```

Select a record exactly when `list_supervision_items` would, reading
`nextAction` with the follow-up rules of the
[MCP contract](https://github.com/{repository}/blob/v{version}/docs/mcp-contract.md):
skip `state: "done"`, and select a record when at least one of these applies at
`asOf`:

| Reason | Applies when |
| --- | --- |
| `check_overdue` | `nextAction.nextCheckAt` is at or before `asOf` |
| `handoff_unacknowledged` | A handoff was sent, acceptance is not confirmed, and `nextCheckAt` is missing or at or before `asOf` |
| `commitment_missed` | The calendar day after `dueDate` has started in the deployment display timezone (UTC unless configured) |
| `next_step_missing` | There is no `nextAction.label`, legacy `nextAction.text`, string `nextAction` or `nextStep` |

A record is a user decision when `requestedFrom` is a non-empty list of valid
principals and `state` is not `paused`, `deferred` or `backlog`. If the display
timezone is unknown, treat a `dueDate` as missed only once the following day has
started at UTC−12 and say that the timezone was assumed. The fallback must select
the same records with the same reasons as the compact list.

## Group records by commitment

Several records can track one commitment, for example a task and its linked
subtasks. Before deciding anything, group the selected records by commitment:

1. For each selected record, call `list_task_relationships` and read the linked
   records with `get_record`, even when they were not selected.

   ```json
   {"tool": "list_task_relationships", "arguments": {"taskId": "sample:deploy-plan"}}
   ```

2. Two records with a structured handoff share a commitment when they name the
   same `responsible` party and their `nextAction.handoff.evidence` share a URL.
3. A record without a structured handoff joins a commitment only when a task
   relationship links it to a record of that commitment and its own `links`
   contain that commitment's handoff URL.
4. The same owner, the same responsible party or a relationship alone is never
   enough. Unrelated commitments of the same owner or responsible party stay
   separate and each get their own follow-up.
5. Leave `done` and `paused` records out of every group.

**A missing structured action is not proof that no next step exists.** For a
record without a structured `nextAction`, first reconcile its legacy text
(`nextStep`, string `nextAction`, `status`), its `links` and its relationships.
Do not write a "no next step" state, close the record or ask the user because a
structured field is missing. If the record still cannot be matched to a
commitment, report it as an owner follow-up with what you checked and leave it
unchanged.

The **anchor** of a commitment is the record with a structured handoff whose ID
sorts first in binary order. Every overlapping pass picks the same anchor.

## Decide per commitment

Re-read every record of the commitment, then apply the first matching row:

| Current evidence | Action |
| --- | --- |
| The responsible party sent a replacement plan after the handoff | Record it on the anchor, unless a record of the commitment or linked to it already links it (see [Acknowledgement and replacement plan](#acknowledgement-and-replacement-plan)). Send nothing. |
| The responsible party acknowledged the handoff after it was sent | Record the acceptance. Send nothing. |
| The anchor has a `reminder` and a `nextCheckAt` after `asOf` | This follow-up is already claimed. Copy the anchor's schedule to due records of the commitment. Send nothing. |
| The anchor's `reminder.outcome` is `pending` | [Reconcile the earlier attempt](#ambiguous-outcomes) before anything else. |
| No record of the commitment is due | Do nothing. |
| A due record, with contact paused or not authorized | Schedule a recheck. Send nothing. |
| A due record, contact authorized | [Claim, then send](#claim-before-sending) one follow-up. |

When the anchor's `nextAction.escalation.policy` is set, decide with the
[escalation workflow](escalation.md) instead of this table, and group its
records as described under
[Commitment and anchor](escalation.md#commitment-and-anchor).

A record is due when `nextCheckAt` is at or before `asOf`, or when it has no
`nextCheckAt` and either an unacknowledged handoff or a missed `dueDate`.

## Claim before sending

The anchor's revision is the lock that prevents duplicate follow-ups across
overlapping checks, retries and concurrent passes. Claim and send only for the
anchor's plan. Once a replacement plan is recorded for the commitment, the
original plan that other records may still hold is covered: never claim, send
or copy a schedule for it.

1. Write the claim to the anchor with its current `expectedRev`, before sending.
   Resend the whole `nextAction` (nested objects are replaced), keep `label`,
   `responsible`, `handoff` and any `acceptance`, set `lastReminderAt` to `asOf`,
   set `nextCheckAt` to the recheck time, and add
   `"reminder": {"outcome": "pending"}`. Use the interval set by the owner or the
   mandate; otherwise recheck one day later.
2. On `rev_conflict`, send nothing. Read the commitment again and decide again
   from the table above; normally the other pass's claim is now visible.
3. Send one follow-up to the responsible party in the commitment's work thread.
   Name every record of the commitment, the expired plan and its time, and ask
   for the current state or a replacement plan. Do not execute or re-approve the
   expired plan.
4. When delivery is confirmed, write `"reminder": {"outcome": "sent", "evidence":
   [...]}` with the message link to the anchor.
5. Copy `lastReminderAt`, `nextCheckAt` and `"reminder": {"outcome": ...,
   "recordId": "<anchor>"}` to the other due records of the commitment, each with
   its own revision check. Never change legacy records that have no structured
   `nextAction`; the follow-up already names them.

`reminder` and `request` are additional `nextAction` keys used by this
workflow; the server stores them unchanged. Follow-up writes never change
`checkedAt`; use `check_record` only after a real source check.

### Ambiguous outcomes

When the send times out or its result is otherwise unknown, the reminder may or
may not have arrived. Leave `reminder.outcome` as `pending`, set `nextCheckAt` one
hour after `asOf` and say that delivery is unconfirmed. Never retry blindly. In the
next due pass, reconcile the thread first:

- The message is there: record `sent` with its link and set `nextCheckAt` to the
  recheck time after `lastReminderAt`. Send nothing more for this window.
- The thread is readable and has no message from you at or after
  `lastReminderAt`: the attempt did not arrive. Claim again and send.
- The thread cannot be read: send nothing, keep `pending`, report the missing
  source and recheck one hour later.

## Pause and no-contact

- Do not contact anyone about a record whose `state` is `paused`, and do not
  rewrite it.
- Honor every no-contact instruction from the user, the owner, the record text
  or the work thread, for example "do not contact Sample tester until
  2026-03-20". Send nothing, set `nextCheckAt` of the due records to the end of
  that window, and record the instruction in `status`.
- If the mandate does not cover contacting the responsible party, send nothing.
  Schedule a recheck, record in `status` that a follow-up is needed but not
  authorized, and report it to the user once. Do not turn it into a user request.

## Acknowledgement and replacement plan

**Sending is distinct from confirmed takeover.** A sent handoff or reminder,
delivery, a read receipt or a generic "thanks" never confirms acceptance, and a
reminder message is never acceptance evidence.

- When the responsible party acknowledges the handoff, write `acceptance` with
  its time and a link to the acknowledgement. Drop `reminder`, keep
  `lastReminderAt`, and schedule `nextCheckAt` for the replacement plan.
- Keep an existing request on the user (`requestedFrom`, `waitingOn`) pending
  until the responsible party confirms takeover, or until the documented
  exception in the [side-chat workflow](side-chat.md#relay-authorized-decisions)
  applies. When takeover is confirmed, clear the user from `requestedFrom` in the
  same revision-checked write.
- When the responsible party sends a replacement plan, record it once per
  commitment, on the anchor only, with its `expectedRev`. Write it as a new
  `nextAction` with its own `label` and `responsible`, without the old `handoff`,
  `acceptance`, `lastReminderAt` or `reminder`, keep `escalation.commitment` when
  the old action has one, and add the plan message to the anchor's `links`.
- Never write the plan on the other records of the commitment. They may keep
  the original plan; it is covered by the recorded replacement. If any record of
  the commitment or linked to it, including a completed one, already links the
  plan message, it is recorded: write nothing, send nothing and ask nothing. On
  `rev_conflict`, reread; normally the other pass has recorded it.

## Surface user decisions

Surface a decision to the user only when it is actionable now and backed by
current evidence:

- The responsible party has confirmed takeover or sent a replacement plan, and
  that plan needs a specific user choice.
- The question is concrete, such as "Choose the sample deploy window: 2026-03-16
  or 2026-03-18", and links the evidence you read in this pass.
- Write the decision once, on the anchor only, in the same write as the
  replacement plan: `nextAction.label` holds the question. Add the user's
  verified principal to `requestedFrom` unless it is already there. Write the
  question in `waitingOn`, after the text of any other outstanding request, or
  instead of the old text when no other request is outstanding. Record what you
  added in `nextAction.request`: `requested` (the principal, or `null` if it was
  already asked), `waitingOn` (the text you wrote) and `priorWaitingOn` (the
  text before, or `null`). Keep every other request.
- When the user has decided or the plan is complete, retire only that request:
  remove `request.requested` from `requestedFrom`, and if `waitingOn` is still
  `request.waitingOn`, set it back to `request.priorWaitingOn`. Other requests
  stay. No other record of the commitment is asked, then or later.

Do not ask the user while a follow-up is pending, while the responsible party has
not answered, or because a plan expired. A `user_decision` item whose request
has already been handed off and awaits the responsible party's confirmation is
not a new question; report it as handed off.

## Report

End each pass with one short report: the follow-ups sent or intended (one per
commitment, naming its records), acceptances and replacement plans recorded,
records skipped for pause, no-contact or missing authorization, unresolved
records, unverified sources, and at most one concrete question per decision that
is ready. Say "nothing is needed from you" when no decision is ready.

## Dry run

A dry run uses a clean install with synthetic records and threads only; never run
it against a live instance or real channels. Follow every step above, including
claims written to the synthetic store, but never call a messaging tool: record
each message you would send (recipient, records, thread and text) as an intended
action in the run log.

### Synthetic walkthrough

All data is synthetic. The plan thread is `https://example.com/threads/deploy`
and the user is `user@example.com`. On a fresh install, seed an expired plan:

```json
{"tool": "upsert_record", "arguments": {"id": "sample:deploy-plan", "expectedRev": 0, "patch": {"name": "Deploy the sample build", "owner": "Sample operator", "state": "waiting", "status": "Sample builder planned to deploy the sample build by 2026-03-11.", "nextStep": "Sample builder deploys the sample build.", "waitingOn": "Sample builder", "links": {"plan": [{"label": "Plan thread", "url": "https://example.com/threads/deploy"}]}, "nextAction": {"label": "Deploy the sample build", "responsible": "Sample builder", "handoff": {"sentAt": "2026-03-09T09:00:00Z", "evidence": [{"label": "Plan thread", "url": "https://example.com/threads/deploy"}]}, "nextCheckAt": "2026-03-11T09:00:00Z"}}}}
```

1. **Expired plan, overlapping passes.** At `2026-03-12T09:00:00Z` two passes run
   at once and both select the record with `check_overdue` and
   `handoff_unacknowledged`. The thread has no reply. One pass claims revision 1;
   the other receives `rev_conflict`, rereads, sees the claim and stops. Exactly
   one follow-up to Sample builder is intended. No message is sent, nothing is
   asked of the user, and the deploy is not executed.

   ```json
   {"tool": "upsert_record", "arguments": {"id": "sample:deploy-plan", "expectedRev": 1, "patch": {"status": "Plan expired; follow-up to Sample builder claimed at 2026-03-12T09:00:00Z, delivery not confirmed.", "nextAction": {"label": "Deploy the sample build", "responsible": "Sample builder", "handoff": {"sentAt": "2026-03-09T09:00:00Z", "evidence": [{"label": "Plan thread", "url": "https://example.com/threads/deploy"}]}, "lastReminderAt": "2026-03-12T09:00:00Z", "nextCheckAt": "2026-03-13T09:00:00Z", "reminder": {"outcome": "pending"}}}}}
   ```

2. **Repeated check.** Another pass an hour later selects nothing: the recheck is
   scheduled. No second follow-up is intended.
3. **Acknowledgement.** Sample builder replies at `2026-03-12T15:00:00Z`
   (`https://example.com/threads/deploy/2`) that it takes the work over and will
   send a replacement plan. The pass at the recheck time records the acceptance,
   sends nothing and still asks nothing of the user.

   ```json
   {"tool": "upsert_record", "arguments": {"id": "sample:deploy-plan", "expectedRev": 2, "patch": {"status": "Sample builder confirmed takeover at 2026-03-12T15:00:00Z; awaiting a replacement plan.", "nextAction": {"label": "Deploy the sample build", "responsible": "Sample builder", "handoff": {"sentAt": "2026-03-09T09:00:00Z", "evidence": [{"label": "Plan thread", "url": "https://example.com/threads/deploy"}]}, "acceptance": {"confirmedAt": "2026-03-12T15:00:00Z", "evidence": [{"label": "Acknowledgement", "url": "https://example.com/threads/deploy/2"}]}, "lastReminderAt": "2026-03-12T09:00:00Z", "nextCheckAt": "2026-03-14T09:00:00Z"}}}}
   ```

4. **Replacement plan and one decision.** Sample builder proposes deploying on
   2026-03-16 or 2026-03-18 and asks the user to choose
   (`https://example.com/threads/deploy/3`). The next pass replaces the expired
   plan and surfaces exactly one concrete decision with that evidence. Later
   passes do not ask again.

   ```json
   {"tool": "upsert_record", "arguments": {"id": "sample:deploy-plan", "expectedRev": 3, "patch": {"state": "approval", "status": "Sample builder sent a replacement plan at 2026-03-13T12:00:00Z.", "nextStep": "User chooses the sample deploy window.", "waitingOn": "User: choose the sample deploy window", "requestedFrom": [{"email": "user@example.com"}], "links": {"plan": [{"label": "Plan thread", "url": "https://example.com/threads/deploy"}, {"label": "Replacement plan", "url": "https://example.com/threads/deploy/3"}]}, "nextAction": {"label": "Choose the sample deploy window: 2026-03-16 or 2026-03-18", "responsible": "User", "request": {"requested": {"email": "user@example.com"}, "waitingOn": "User: choose the sample deploy window", "priorWaitingOn": null}}}}}
   ```

Compare the dry run's intended actions between two overlapping passes: they
must name the same single follow-up. Where both selection methods are available,
the fallback must select the same records as `list_supervision_items`.
