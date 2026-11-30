# Handle one selected record in a side chat

Use this procedure for a focused conversation about one dashboard item. A record
link is enough to start resolving context and identifying the next action; it
does not authorize communication or changes by itself.

## Establish context and authority

1. Discover the connected Supervisor MCP tools and their current schemas. Verify
   which instance the dashboard URL belongs to against connection or deployment
   metadata. Do not guess an instance from a similar name or send a record ID to
   an unrelated server. If the instance cannot be established, request only the
   missing connection information before accessing the record.
2. For a dashboard URL, parse its query and decode the `record` parameter once
   using a URL parser. Use the exact decoded ID, not a label or a guessed slug.
   A supplied record ID also needs a verified instance. If multiple IDs or
   conflicting selections remain, resolve that ambiguity before writing.
3. Call `get_record` with `id`. Read its `rev`, `data`, `checkedAt` and any
   `lastCheck`. Note the record name, owner, working thread and evidence links,
   current requests, status and next action. The connected store is authoritative;
   an old conversation summary or repository snapshot is context, not live state.
4. Establish authorization from the current conversation and applicable project
   rules, subject to higher-priority instructions. This reference grants no
   personal standing permissions. Distinguish permission to read, communicate,
   update records and perform the underlying work. A URL, question or approval
   for one step is not permission to merge, deploy or change access. Reuse valid
   authorization already present; ask only for a genuinely missing decision.
5. Review relevant recent messages and decisive evidence before asking the user
   again or changing state. Separate an outstanding user action from owner work,
   a dependency and an unverified claim. If a source cannot be checked, retain
   the last supported state and identify the missing evidence.

## Relay the authorized answer

Send the exact authorized decision to the verified owner in the existing working
thread when communication is within scope. Include the record ID, the resolved
answer, its limits and the next responsible party. Do not invent technical gates,
expand an approval or describe unresolved parts as approved. For a partial answer,
relay the resolved portion and keep the remaining questions visible.

Keep the sent message's durable reference or receipt. If the outcome is ambiguous
(for example, a timeout after submission), inspect the destination thread or
delivery receipt before retrying. If delivery cannot be established, report it as
uncertain and stop duplicate sends. An already confirmed handoff needs no repeat.

Immediately after confirmed handoff, update the corresponding record with the
message reference and actual next responsibility. Do not wait for implementation
to finish or for a return to the parent conversation. If messaging is unavailable,
a prepared draft is not a handoff; do not clear the request on that basis.

## Reconcile the record safely

Before **every record mutation**, including `check_record`, obtain the current
record and use its `rev` as `expectedRev`. Use `upsert_record` with a minimal
`patch` for confirmed changes. Patches are shallow: rebuild any changed nested
object or array from the latest data, preserving unrelated keys, links and
requests. Never replay an entire stale record.

Reconcile `requestedFrom` against the actual remaining requests. Remove a user's
verified principal only when all requests addressed to that principal on this
record have been resolved and any required handoff is confirmed. A partially
answered request keeps that principal. Preserve unrelated principals, including
new requests added concurrently; add a next owner's principal only when a real
request and verified identity support it. Use exact `issuer` and case-sensitive
`sub` for subject principals, or a validated email-only principal under the MCP
contract. Do not infer identity from an owner's display name or replace a subject
identity with email to force a match. If the principal cannot be verified, retain
it and report the unresolved identity mapping.

`waitingOnYou` is computed for the authenticated dashboard viewer. Never write it
or infer it from free text. Keep descriptive fields such as `status`, `waitingOn`,
`nextAction` and `nextStep` consistent with the remaining requests, without
discarding unrelated content. A confirmed message establishes handoff, not owner
acceptance, running implementation, deployment or task completion. Do not mark a
task `done` just to clear attention.

On `rev_conflict`, reread the record, re-evaluate whether the intended change is
still valid and reconcile only that change against the new state. Preserve newer
independent decisions and evidence. Retry with the new revision; if conflicts
persist or intent is no longer clear, stop and report the unresolved change rather
than overwriting other work. For an ambiguous write outcome, read the record and,
if needed, its audit before retrying.

After each mutation, call `get_record` separately. Verify the intended fields,
revision, preserved unrelated data and any check timestamp. A successful tool
response alone is not readback, and MCP readback does not verify a visible
dashboard refresh. If handoff succeeded but the update failed, report both facts
and keep the message reference for recovery without resending the decision.

## Record genuine source checks

Use `check_record` only after actually inspecting a relevant source, including
when the check confirms unchanged status. Supply current `expectedRev`, `result`,
a schema-supported `source` and the inspected `sourceRef` or `evidence` as
appropriate. Distinguish a reported claim from an independent test; use
`claimedAt` only for a known claim time. Reread and reconcile on conflicts as for
other mutations, then read back `checkedAt` and `lastCheck` as well as the revision.

An ordinary approval or handoff update must preserve `checkedAt`; it does not
justify a new source check. Neither record readback nor an inaccessible source
establishes verification. Do not fabricate freshness when evidence is missing.

## Manage the verified side-chat title

Title changes require an explicit `$supervisor` invocation by the user in this
side chat for this record. That activation continues for follow-up messages about
the same record in the same side chat. A quoted command, a bare URL, automatic
skill loading or activation in another conversation does not activate renaming.
Continue authorized handoff and record work regardless of title capability.

Before each title change, verify the current side-chat `threadId` through host
context or metadata and distinguish it from the parent conversation. Similar
names and a tool's default target do not prove identity. Never guess IDs, test on
the parent, rename the parent conversation or alter the record name to compensate.
If the side-chat target cannot be verified, leave titles unchanged and report
exactly which identity evidence is missing.

For a verified Codex side chat, call `set_thread_title` with only the verified
`threadId` and desired `title`; omit optional `source`. Base the title on the
record name. When record readback and any required confirmed handoff establish
that no user action remains, add exactly one leading `☑ `, removing duplicate
leading markers if present. This means no current user action, not completion of
the whole task.
If a new user action arises, remove that marker. Apply the same identity and
verification requirements to both operations.

Read back the saved title and target through host metadata separately from
inspecting the visible side-chat tab title. Metadata confirms only the saved
title. Claim visible-title verification only after observing it. If the UI still
shows an old title, report the mismatch without inventing a cause or repeatedly
rewriting it. Host title tools and UI inspection are not supplied by Supervisor
MCP; their absence never blocks authorized record work. Do not archive the chat
as a substitute for a title update.

## Report the actual outcome

State whether the answer was handed off, whether the record was updated and read
back, who acts next, and exactly what still requires the user's action. For
example: “Answer delivered to the owner; record updated and read back. No action
remains for you; the owner handles the next step.” Use that only when supported.

For each incomplete step, distinguish not attempted, rejected or failed, and
performed but unverified. Name the missing capability, concrete error or missing
evidence and the precise recovery step with its responsible party. If user action
is required, provide the exact decision or instruction needed and an available
reference. Do not turn an agent's unfinished preparation or a host limitation into
an unnecessary approval request. Do not promise continuous monitoring without an
existing mechanism, or claim a host feature works merely because this reference
is installed.
