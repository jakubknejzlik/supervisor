---
name: supervisor-sidechat-workflow
description: Handle one selected Supervisor dashboard record in a focused side chat. Resolve the record, relay authorized user decisions to the responsible agent, update the record through the Supervisor MCP with a revision check and readback, and keep the side-chat title and its ☑ marker in sync.
---

# Supervisor side-chat workflow

This is the only maintained source for the side-chat workflow. The
[`supervisor` skill](../supervisor/SKILL.md) links here and describes the MCP
tools; follow it for tool semantics, scopes and readback rules.

The parent conversation coordinates the overall supervision. A side chat is a
child conversation that handles **one** dashboard record, so the user does not
have to visit every chat to learn what is waiting on them. When the user shares a
dashboard link without other text, find the current concrete next step for that
record and help resolve it within the authorized scope. Do not ask again whether
you may read the record.

## Before you answer

Load this skill before the first substantive answer about a selected record. Do
not rely only on its description or on a summary of an earlier chat. Reading the
record and repeating its question is not the whole workflow. Before replying,
check that each applicable step below ran, or report why it did not:

1. Resolve the selected record and read it through the MCP.
2. Check the deciding source and record the verified state.
3. Set the side-chat title, when explicitly invoked in this side chat.
4. Relay any new user decision to the responsible agent.
5. Update the record with a revision check, then read it back.
6. Add or remove the `☑` marker, and say what, if anything, still needs the user.

Discover the available Supervisor MCP, thread and messaging tools first. An
installed skill does not prove that a tool is connected. Describe a missing tool
or a specific rejected operation exactly. Do not confuse it with missing user
authorization. Never fall back to publishing live data through Git or exports.

## Authorization boundaries

Each side chat keeps the boundaries that already apply to Supervisor work. It
gains no new authority by being a side chat, and loses none either:

- Within the mandate the user has granted for Supervisor work, a side chat may
  read sources, request status from responsible agents, relay approved
  instructions and update the matching record through the connected MCP. A
  routine handoff in that scope needs no fresh confirmation just because it
  happens in a side chat.
- Supervisor does not decide technical solutions, scope, priorities or
  production go-ahead on behalf of the owner or the user. Respect the project's
  current approvals and exceptions. A question, a "will look" reply or a bare
  URL is not approval to merge or deploy.
- Update only the selected record, plus aliases of the same request that would
  otherwise keep asking the user for the same answer. Do not change other
  records' scope.
- Start new runs, scheduled checks or automation only when the current request
  asks for them. Do not promise continuous monitoring without an existing
  mechanism.
- Delegating a concrete, executable step to a subagent, when one is available
  and the user allows it, does not expand permissions for external
  communication, data changes or deployment. Give it the outcome, the
  authorization limits, the responsible owner and the evidence it must return.
  Check that its result is confirmed by the working source before you rely on it.
- A higher-priority instruction always wins. If something says the side chat is
  read-only, find its real source first: a concrete instruction, a technically
  rejected write, or only an inherited summary or assumption. Respect a real
  instruction and quote what it blocks. Do not claim that rules allow only reads
  when you cannot show where that rule comes from.

## 1. Resolve the selected record

1. Take the dashboard URL, for example `https://<host>/?record=<encoded-id>` or
   the same with a configured base path. Decode the exact value of the `record`
   query parameter with a URL parser. Do not trim, guess or rebuild it.
2. Call `get_record` with that exact `id` on the connected instance. Note its
   `rev`, `checkedAt`, exact `name`, owner or agent, and working links. The live
   MCP record is the source of truth. Git snapshots, exports and earlier chat
   summaries are not.
3. If the record does not exist, or the MCP is unavailable, say so. Do not
   substitute a similar record.

## 2. Check the source and record the verified state

1. On each explicit invocation, open the source that can confirm or change the
   state or the waiting reason: the working thread, issue tracker, pull request,
   CI run or deployment. A recent `checkedAt` helps choose the scope of that
   check; it does not prove that the record is current. If the last check is old
   or missing, also read newer replies in the working thread.
2. Before replying, write confirmed changes to the state, waiting reason, next
   step and links with `upsert_record` (section 5). Then call `check_record`
   with the current revision, the result and a reference to the source you
   actually checked, even if it confirmed the same state. Read the record back.
3. If you cannot verify the deciding source, keep the last documented state and
   its `checkedAt`. Name the missing source and describe the state as last
   documented. Record any partially confirmed progress with its scope and mark
   what remains unverified.

## 3. Title the side chat

1. Change the side-chat title, including adding or removing `☑`, only after the
   user explicitly invoked the `supervisor` skill or this skill in this side chat
   for this record (for example `$supervisor` with the dashboard link). One
   invocation covers later messages about the same record in the same side chat.
   A bare link, an automatically loaded skill, a quoted command or an invocation
   in another conversation does not start this step. In those cases continue
   with the other steps and do not report the title as a failed attempt.
2. **Never rename the parent conversation**, the main supervision thread or a
   regular project thread. Before each title change, verify from host metadata
   that the target is this side chat. A similar name or a tool's default target
   does not prove identity. Without a verified target, leave the title unchanged
   and say what is missing.
3. For a Codex side chat, call `set_thread_title` with exactly two arguments: the
   verified side-chat `threadId` and the desired `title`. Omit the optional
   `source` argument.
4. Distinguish three values: the desired title from the dashboard record, the
   saved title returned or read back from the thread metadata, and the displayed
   title the user sees on the tab. A successful call or metadata readback proves
   only the saved title. If you verified only metadata, say so and do not claim
   the visible tab changed. A screenshot or user report showing another title is
   evidence of a mismatch that metadata cannot override. Treat any cause, such as
   wrong targeting or a stale view, as a hypothesis until verified.
5. If the saved title matches but the user still sees the old title, repeat the
   call once with the same verified `threadId` and `title`, without `source`.
   Then verify the display if you can.
6. If verification shows that another thread changed, restore its previously
   documented title and fix the targeting. Never try random IDs or test writes
   on an unverified thread.
7. The title is not a prerequisite for the rest of the work. If it cannot be
   set, continue with the handoff and the record update. Do not rename the
   record and do not archive the chat.

## 4. Relay decisions and hand off

- For an open record, find what is actually holding it. Check in the working
  source whether work is running and what result or identifier proves it. When
  that evidence is missing, ask the responsible owner for the concrete next step
  and why it has not happened yet, and mark the state as unverified.
- If the owner can continue within the scope already granted, ask them to do so
  and follow up on the result. Waiting for the owner's work, review or
  deployment is a reason to keep coordinating, not a question for the user.
- Record a new action for the user only when the owner has exhausted the steps
  within their mandate and cannot continue without a specific input. State the
  exact action or approval wording, how to do it, a link and the owner's
  follow-up step.
- Read newer messages and decisions so an already approved step does not return
  to the user. Separate a real user action, an agent's own unstarted step, a
  dependency and missing evidence. Clear technical ambiguity with the
  responsible agent, not the user.
- When the user answers, relay the exact approved instruction to the responsible
  agent in the existing working thread right away, without waiting to return to
  the parent conversation. Include the record, the answer, its approved scope and
  who acts next. Do not present unapproved parts as approved and do not add your
  own technical conditions. For a partial answer, relay the resolved part now
  and keep the remaining questions visible.
- After sending, record a link to the message and a status such as "handed off,
  waiting for confirmation from the owner". Keep the existing request on the user
  until the responsible agent confirms it can continue with that input or shows
  the follow-up step. Delivery, a read receipt or a generic thank-you is not
  confirmation. For a concrete written instruction you may clear the request
  earlier only after an unambiguous handoff to the correct owner, when the next
  responsibility is documented and nothing more is needed from the user; say that
  the owner's confirmation is still missing.
- A clarifying question from the user does not close the request. Read the
  answer in the source, evaluate it and continue. If it shows that the original
  request no longer applies, record that documented change.
- Give the owner reasonable time to respond and check the working thread. If it
  is unclear whether a message was sent, check the thread before resending; never
  repeat an instruction that was already delivered.

## 5. Update the record with a revision check and readback

- Before every write, read the current `rev`. Write with `upsert_record` and
  `expectedRev`, then confirm the result with a separate `get_record`.
- On `rev_conflict`, read the record again and reapply **only your own change**
  with the new revision. Keep independent newer decisions, links and unrelated
  fields from the other writer.
- In `status`, keep the user's approval, the handoff, the owner's acceptance and
  documented running work or results apart. A plan or a sent message is not
  running work or a finished deployment.
- When the owner's acceptance is documented, remove the handled action from
  `nextAction` and rewrite `waitingOn` and `nextStep` to the real next step. Keep
  only concrete open actions. When none remain for the user, also clear the user
  from `requestedFrom`, which is the verified signal the dashboard uses for
  "waiting on you", and drop the stale request from the text.
- A handoff does not move the whole record to `done`. The state matches the real
  phase, for example waiting on the owner or verification.
- A routine approval or handoff write does not change `checkedAt`. Use
  `check_record` only after a real source check and say what was verified. An
  agent's message is not its own operational test. A successful MCP readback is
  not an observed dashboard update in the browser.
- If the handoff failed, do not record it as handed off and keep the request on
  the user. If the handoff succeeded but the write failed, report both facts. A
  missing MCP connection means the dashboard did not change; never pretend the
  record is unblocked.

## 6. The ☑ marker

After an explicit invocation in this verified side chat, keep the title prefix in
sync on every check and every follow-up message about the same record. `☑ `
means: nothing is waiting on the user right now. The responsible agent may still
have work.

- As soon as you document at least one concrete open user action for this record,
  including confirming an existing request, remove `☑ ` from the title. Do this
  without waiting for the dashboard write, and verify the saved title before
  replying.
- When every user action for the record is documented as resolved and the
  dashboard write is verified by readback, add `☑ ` as the last step. Do not add
  it twice.
- Use the targeting and verification rules from section 3 in both directions.
  If you can confirm only the saved title, say so, together with the concrete
  action that is still waiting on the user, if any.

## Report unfinished steps

If any step stays unfinished, explain it in the final reply without waiting to be
asked: which step; whether it was not attempted, failed with an error, or ran but
could not be verified; the concrete documented reason or error; and what remains.
If the cause is unknown, say so rather than presenting a guess as fact. Never
describe an untried operation as a failed attempt. Say whether the next step is on
Supervisor, the responsible agent or the user, and do not create a new request for
the user when nothing is needed from them. This applies to loading context,
titles, handoffs, MCP writes, readbacks and the final `☑`.

## Closing message

End with a short, clear message so the user does not have to infer the waiting
state from history, for example:

- "The owner confirmed they can continue. The dashboard is updated and read back.
  The owner has the next step."
- "Handed off. Waiting for the owner to confirm they can continue. Nothing new is
  needed from you."
- "Handed off. Still needed from you: …" with the open points and links.
- "Not handed off; dashboard unchanged: …" with the exact failure and next step.

Resolving the current answer does not finish the underlying project. Link each
work item you mention to its documented ticket, thread, pull request or preview.

## Worked example (synthetic)

All names, IDs and hosts below are neutral placeholders. Each `sidechat-example`
block is one call, and the repository's tests replay them against a local
Supervisor server and a mock host with a parent and a child conversation.

The user opens a side chat (`example-side-chat`, a child of `example-parent`) for:

<!-- sidechat-example:url -->
```text
https://supervisor.example.com/?record=example%3Areview
```

The decoded `record` is `example:review`. `get_record` returns revision 1 with a
`nextAction` and `requestedFrom` addressed to the user. After the explicit
invocation, title the side chat without `☑` because the user has an open action:

<!-- sidechat-example:title-open -->
```json
{"tool": "set_thread_title", "arguments": {"threadId": "example-side-chat", "title": "Review example"}}
```

Read the saved title back and check the displayed title separately. The parent
title stays unchanged.

The user approves. The first relay to the owner fails, so record nothing and keep
the request. Once a relay is delivered, record the handoff while the request stays
on the user:

<!-- sidechat-example:handoff -->
```json
{"tool": "upsert_record", "arguments": {"id": "example:review", "expectedRev": 1, "patch": {"status": "User approved the release; handed to Example agent, waiting for confirmation", "waitingOn": "Example agent"}}}
```

The owner confirms. Meanwhile another writer set a due date, so a write with the
revision you read (2) returns `{"error": "rev_conflict", "currentRev": 3}`. Read
the record again and reapply only your change with `expectedRev` 3:

<!-- sidechat-example:confirmed -->
```json
{"tool": "upsert_record", "arguments": {"id": "example:review", "expectedRev": 3, "patch": {"status": "Example agent confirmed it can publish the release", "waitingOn": "Example agent", "nextStep": "Example agent publishes the release", "nextAction": null, "requestedFrom": []}}}
```

The readback shows your fields and the other writer's due date. No user action
remains, so add the marker as the last step:

<!-- sidechat-example:title-done -->
```json
{"tool": "set_thread_title", "arguments": {"threadId": "example-side-chat", "title": "☑ Review example"}}
```

Later the owner records a new action for the user. Remove the marker before
replying and tell the user what is needed:

<!-- sidechat-example:title-reopened -->
```json
{"tool": "set_thread_title", "arguments": {"threadId": "example-side-chat", "title": "Review example"}}
```
