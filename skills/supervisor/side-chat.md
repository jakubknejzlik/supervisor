# Supervisor side-chat workflow

This is the detailed workflow for handling one Supervisor dashboard record in a
side chat. It is part of the [Supervisor skill](SKILL.md); keep the shared MCP
rules there and the side-chat procedure here.

The parent conversation coordinates the overall work. A side chat handles exactly
one record, so the user does not have to visit every chat to learn what is
waiting on them. A dashboard link on its own, such as
`https://supervisor.example.com/?record=example%3Aside-chat`, means: find the
current concrete next step for that record and help resolve it within the
authorized scope. Do not ask again whether you may read the record.

## Before every reply

Load this workflow before the first substantive reply about a linked record; a
skill description or an earlier chat summary is not enough. Reading the record
and repeating its question is not the whole procedure. Before replying, confirm
that each applicable step ran, or name the concrete obstacle (see
[Unfinished steps](#unfinished-steps)):

1. The record was resolved and read through the connected MCP.
2. The deciding work source was checked, and the verified state was written with
   a revision check and read back.
3. Any new user answer was relayed to the responsible agent.
4. Remaining user actions were made explicit.
5. The side-chat title was handled, when this chat may be renamed.

## Authorization boundaries

Each side chat keeps the authorization boundaries it already has. This workflow
does not grant new permissions. Within the mandate the user has given for
Supervisor work in this installation, a side chat may read sources, ask
responsible agents for status, relay approved instructions and update the
corresponding record through the connected MCP. Higher-priority instructions and
the actual capabilities of the tools still apply.

- Supervisor does not decide technical solutions, scope, priorities or production
  go-ahead on behalf of an owner or the user. Respect the project's current
  approvals and exceptions. A question, "take a look" or a bare URL is not an
  approval to merge or deploy.
- Delegating a step to a subagent or another agent never widens authority for
  external communication, data changes or deployment. Inherited history alone
  is not a mandate. Start new runs or recurring checks only when the current
  request asks for them.
- Discover the available Supervisor MCP and communication tools; an installed
  skill is not proof of a connection. Report a missing tool or a specific denied
  operation precisely. Do not mistake it for missing user authorization, and do
  not publish live data through Git or exports instead.
- If a "side chat is read-only" restriction appears, identify its real source
  first: a specific applicable instruction, a technically denied write, or only
  an inherited summary or assumption. Respect a real higher-priority instruction
  and quote its relevant requirement and origin. If the source cannot be shown,
  do not claim that the rules allow only reading.

## Resolve the selected record

1. Decode the exact `record` query parameter from the dashboard URL once. Call
   `get_record` with that ID through the connected MCP, not through a Git
   snapshot or export. Note the `id`, `rev`, `checkedAt`, `name`, owner or agent,
   and work links. If the record does not exist, say so; do not guess a similar ID.

   ```json
   {"tool": "get_record", "arguments": {"id": "example:side-chat"}}
   ```

2. On each explicit invocation, open the source that can confirm or change the
   state or wait: the issue, pull request, CI run, deployment or the owner's work
   thread. If `checkedAt` is missing or hours old, also read newer replies in the
   work thread. `checkedAt` helps choose the scope of the check but does not
   prove the record is current. For a fresh record, a targeted check of the
   deciding source is enough.
3. Write confirmed changes with a revision check (see
   [Update the record](#update-the-record)). Then call `check_record` with the
   current revision, the result and a reference to the source you actually
   checked, even when the check confirmed the same state. Read the record back
   and verify the state and check time.
4. If the deciding source cannot be verified, keep the last documented state and
   its `checkedAt`. Say which source or detail is missing and describe the state
   as last documented. Record a partial confirmed change only with its proven
   scope, and mark what remains unverified.

## Relay authorized decisions

- For an open record, find out what is actually holding it. Check in the work
  source whether work is running and with which verifiable result or identifier.
  If a result or run is missing, ask the responsible owner for the concrete next
  step and why it has not happened. Mark missing evidence as unverified.
- Read newer relevant messages and decisions so an approved step is not returned
  to the user again. Distinguish a real user action, an agent's own unstarted
  step, a dependency and missing evidence. Give the user a clear concrete
  question, not shorthand from an old record. Clarify technical uncertainty with
  the responsible agent.
- Record a new wait on the user only when the owner has exhausted the steps in
  their mandate and cannot continue without specific input. State the exact
  action or approval wording, a usable procedure, a link and the owner's
  following step.
- When the user answers, relay the exact approved instruction to the responsible
  agent in the existing work thread right away; do not wait to return to the
  parent conversation. Include the record, the answer, its valid scope and who is
  responsible next. Do not mark unapproved parts as approved and do not add your
  own technical conditions.
- After sending, record the message link and the status "handed off, awaiting
  confirmation from the owner". Keep the existing wait on the user until the
  responsible agent confirms that it can proceed with this input or shows the
  following step. Delivery, a read receipt or a generic "thanks" is not enough.
  If the agent needs more, clarify exactly what is missing and who has the next
  step.
- For a concrete multi-step written instruction, also prefer to wait for
  confirmation. You may clear the user's wait earlier only after a verified,
  unambiguous handoff of an actionable instruction to the right owner, when the
  next responsibility and prerequisites are documented and nothing remains for
  the user. Say that the agent's confirmation is still missing.
- A verification question from the user does not close a wait by itself. Read
  the answer in the source, evaluate it and continue. If it proves the original
  request no longer applies, write that documented change to the record.
- For a partial answer, relay the resolved part now and keep the remaining
  questions visible. If the answer reveals the agent's own unfinished step, do
  not ask the user for another generic approval just for that preparation.
- When a handoff fails, do not record it as handed off. Keep the wait on the
  user, state the exact failure, and record only what is verified. When the
  handoff succeeded but the record write failed, report both facts.

## Update the record

The connected MCP store is the source of truth for the dashboard. Every write
follows the same sequence:

1. Read the current revision with `get_record`.
2. Call `upsert_record` with that revision as `expectedRev` and a shallow `patch`
   that contains only the fields you are changing.
3. On `rev_conflict`, read the record again. Merge only your own change into the
   new state and keep newer independent decisions, links and unrelated fields.
   Retry with the new revision. Never overwrite a conflicting write blindly.
4. Read the record back with `get_record` and compare the stored fields with the
   intended change before reporting it.

```json
{"tool": "upsert_record", "arguments": {"id": "example:side-chat", "expectedRev": 1, "patch": {"state": "waiting", "status": "Approval handed off; awaiting confirmation from Sample agent.", "nextStep": "Sample agent confirms it can continue with the approval."}}}
```

- In `status`, separate the user's confirmation, the handoff, the owner taking
  over, and a documented run or result. A plan or a sent message is not running
  work or a finished deployment.
- A handoff does not move the record to `done`. The state reflects the real phase,
  such as waiting on the owner or verification. Update related alias records only
  when they would otherwise keep asking for the same answer.
- A handoff write leaves the original request untouched: do not change
  `nextAction`, `waitingOn` or `requestedFrom` until the owner confirms.
- Once the handoff is confirmed, remove the resolved action and rewrite
  `waitingOn` and `nextStep` to match the actual next step. Keep only concrete
  open actions. When no user action remains, remove the user from
  `requestedFrom` and drop the stale request from the text. `requestedFrom`
  holds verified principals only; `waitingOnYou` is a dashboard projection, not a
  writable field.
- Reconcile the structured `nextAction` in the same revision-checked write. The
  dashboard shows `nextAction.label` ahead of `waitingOn`, so a stale label keeps
  asking for the resolved action. If `nextAction` describes the resolved action,
  set it to `null`, or replace it with the whole next concrete action object
  (nested objects are replaced, not merged). If it describes a different action
  that is still open, omit `nextAction` from the patch so it stays unchanged, and
  keep that action in `waitingOn` and the user in `requestedFrom`. Read back and
  confirm that the resolved label is gone and unrelated actions remain.

  ```json
  {"tool": "upsert_record", "arguments": {"id": "example:side-chat", "expectedRev": 3, "patch": {"state": "running", "status": "Sample agent confirmed it is merging the sample change.", "nextStep": "Sample agent merges the sample change.", "waitingOn": "Sample agent", "requestedFrom": [], "nextAction": null}}}
  ```

  When another user action is still open, for example a release date held in
  `nextAction`, clear only the resolved request from the text:

  ```json
  {"tool": "upsert_record", "arguments": {"id": "example:side-chat", "expectedRev": 3, "patch": {"status": "Sample agent confirmed it is merging the sample change.", "nextStep": "User chooses the sample release date.", "waitingOn": "User: choose the sample release date"}}}
  ```
- A plain write of an approval or handoff does not change `checkedAt`. Use
  `check_record` only after a real source check and state what was verified. An
  agent's message is a claim, not an independent operational test; record it as
  a claim with `claimedAt` when relevant.

  ```json
  {"tool": "check_record", "arguments": {"id": "example:side-chat", "expectedRev": 2, "result": "Sample agent confirmed in the work thread that it can continue.", "source": "manual", "sourceRef": "https://example.com/threads/sample", "claimedAt": "2026-01-01T10:00:00Z"}}
  ```

- A successful MCP readback is not an observed live dashboard update.
- Without an MCP connection, the dashboard did not change. Do not claim that
  anything was unblocked.

## Side-chat title

Rename only the verified side chat, and only after the user has explicitly
invoked the Supervisor skill in that side chat for this record. One invocation
covers later messages about the same record in the same side chat. A dashboard
link alone, an automatically loaded skill, a quoted command or an invocation in
another thread does not trigger renaming. **Never rename the parent conversation**
or ordinary project threads. When renaming does not apply, continue with the
other steps and do not report it as a failed attempt.

### Target and call

1. Before the first rename and before every prefix change, verify that you are in
   the side chat for this record and obtain its `threadId` from host metadata
   that identifies the current side chat. Confirm that it is not the parent
   conversation's ID. A similar title or a tool's default target does not prove
   identity. Without a verified target, continue without renaming and say what
   is missing to verify it. Never try random IDs or write to an unverified parent
   thread as a test.
2. For a Codex side chat, call `set_thread_title` with the verified side-chat
   `threadId` and the desired `title`. Omit the optional `source` parameter.

   ```json
   {"tool": "set_thread_title", "arguments": {"threadId": "child-thread-example", "title": "Review sample change"}}
   ```

### Verify saved and displayed titles separately

Distinguish three values:

- the **desired** title, derived from the record's `name`;
- the **saved** title, as returned by the host's thread metadata after the call;
- the **displayed** title, the visible side-chat tab in the application.

A successful call or a metadata readback confirms only the saved title, not the
visible tab. If only the saved title is verified, say exactly that and do not
claim the displayed title changed. A screenshot or user report showing a
different tab title is evidence of a mismatch that metadata cannot override; the
rename stays incomplete for the user. If the saved title matches but the user
still sees the old title, repeat the call once with the same verified `threadId`
and `title`, still without `source`. Treat any cause, such as wrong targeting or
a stale UI, as a hypothesis until verified. If verification shows that another
thread was renamed, restore that thread's original documented title and fix the
targeting.

### Completion marker `☑`

The `☑ ` prefix means "nothing is waiting on the user for this record right
now". The responsible agent may still have work. Reconcile the prefix on every
check and every follow-up message about the record:

- As soon as at least one concrete open user action is documented for this
  record, including confirming a wait that already exists, remove `☑ ` from the
  title. Do this before replying, without waiting for the record write, and
  verify the saved title.
- When all of the user's actions are documented as resolved and the record write
  is verified, add `☑ ` as the last step: `☑ Review sample change`. Never add the
  prefix twice.
- If a new user action appears later, remove the prefix again.

The same target verification and saved-versus-displayed distinction apply in
both directions. The rename is not a prerequisite for the handoff or the record
update. Do not change the record's `name` for it and do not archive the chat.

## Unfinished steps

If any step remains incomplete, explain it in the final reply without waiting to
be asked why. Name the step and say whether it was not attempted, the attempt
failed, or the change ran but is unverified. Give the concrete documented reason
or error and what remains. If the cause is unknown, say so instead of presenting
a guess as fact. Never describe an operation that was not attempted as a failed
attempt. Separate completed parts from remaining ones and say whether the next
step is with Supervisor, the responsible agent or the user. Do not create a new
wait on the user unless you actually need something from them. This applies to
loading context, renaming, handoff, the MCP write, readback and the `☑` marker.

## Closing message

End with a short clear message so the user does not have to derive the wait from
history, for example:

- "Sample agent confirmed it can continue. The dashboard is updated and verified.
  The next step is with Sample agent."
- "Handed off. Waiting for Sample agent to confirm it can continue. Nothing new is
  needed from you."
- "Handed off. Still needed from you: …" with the concrete open points and links.
- "Not handed off; dashboard unchanged: …" with the exact failure and next step.

Resolving the current answer does not complete the project. Without real host
support, do not promise a "side chat done" state; the closing message and the
current dashboard are the substitute signal. Link every referenced issue, pull
request, work thread and preview to its verified source. Do not promise
continuous autonomous monitoring without an existing mechanism.

## Synthetic walkthrough

These scenarios use only mock data. The child side chat is `child-thread-example`
and its parent conversation is `parent-thread-example`; the parent title never
changes. The mock record starts at revision 1, waiting on the user:

```json
{"tool": "upsert_record", "arguments": {"id": "example:side-chat", "expectedRev": 0, "patch": {"name": "Review sample change", "agent": "Sample agent", "state": "approval", "status": "Sample agent asks whether to merge the sample change.", "nextStep": "User approves or rejects the merge.", "waitingOn": "User: approve the sample merge", "requestedFrom": [{"email": "user@example.com"}], "nextAction": {"label": "Please approve the sample merge", "isViewer": true}, "links": {"changes": [{"label": "Sample change", "url": "https://example.com/changes/1"}]}}}}
```

1. **Normal handling.** The user invokes the skill with the dashboard link and
   approves the merge. Remove `☑ ` while the approval is still open, relay the
   approval to Sample agent, write the handoff with `expectedRev: 1`, and read it
   back; `nextAction`, `waitingOn` and `requestedFrom` still hold the request.
   After Sample agent confirms, record the check, clear `requestedFrom` and the
   resolved `nextAction` with `expectedRev: 3`, read back, then add `☑ ` to the
   saved side-chat title and report the displayed title separately. If
   `nextAction` instead holds another open user action, such as choosing a
   release date, keep it and `requestedFrom`, rewrite `waitingOn` to that
   action, and leave the title without `☑`.
2. **Conflicting revision.** Another agent adds a link before your write, so
   `upsert_record` with `expectedRev: 1` returns `rev_conflict` with
   `currentRev: 2`. Read the record again, merge only your fields, retry with
   `expectedRev: 2`, and confirm in the readback that the other agent's link is
   still present.
3. **Failed handoff.** Sending the approval to Sample agent fails. Do not write
   "handed off". Keep `nextAction`, `requestedFrom` and `waitingOn`, record
   only the verified failure, leave the title without `☑`, and close with "Not
   handed off; dashboard unchanged: …" or the exact partial result.
4. **Reopened user action.** After the record was resolved and the title shows
   `☑ Review sample change`, Sample agent asks the user a new question. Remove
   the prefix before replying, record the new action in `nextAction`,
   `waitingOn` and `requestedFrom` with a revision check, and read back.
