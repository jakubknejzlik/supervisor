# Supervisor source coverage workflow

This workflow is part of the [Supervisor skill](SKILL.md). It records which
sources a check covered, so a failed or partial scan is visible and is not
mistaken for a scan with nothing new.

A **source** is one inbox the check scans: each Slack workspace, each email
account and each Jira instance is its own row in the central registry. The
dashboard owner adds, disables and deletes sources in the dashboard settings.
This workflow never adds, disables, deletes or renames a source, and it does not
manage tokens, credentials or access.

## Read the central list

At the start of every check, read the registry once:

```json
{"tool": "list_sources", "arguments": {}}
```

Check exactly the sources listed. The default list contains only enabled
sources that are due now. Each source has a check interval set by the dashboard
owner (`checkIntervalMinutes`, `0` means every check); a source whose interval
has not elapsed since its last attempt is left out until it is due, and a
disabled source is always left out. Do not pass `includeDisabled` or
`includeNotDue` in a check, do not scan a source that is not listed, and record
nothing for it. Never change a source's interval.

Each source has an `id`, `type`, `name`, its last attempt,
`lastCompleteSuccessAt`, `checkpoint`, `checkIntervalMinutes` and
`nextCheckAt`. The checkpoint is the resume position of the last complete scan,
for example a message timestamp or cursor; scan from it when it is set.

## Record one result per source

Inside the existing check, after scanning a source, record exactly one result
for it with `record_source_check`. The server stores the time.

- **`success`**: every item up to the new position was processed. Send the new
  `checkpoint` when the source has one. Only a success moves
  `lastCompleteSuccessAt` and the checkpoint.

  ```json
  {"tool": "record_source_check", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "result": "success", "checkpoint": "1764576000.000100"}}
  ```

- **`incomplete`**: some data was processed but not all, for example paging
  stopped at a rate limit or a timeout. Send a reason and never a checkpoint: the
  next check resumes from the previous checkpoint, so nothing unprocessed is
  skipped. Deduplicate against existing tasks when the same items are read again.

  ```json
  {"tool": "record_source_check", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "result": "incomplete", "reason": "rate_limit", "note": "Stopped after 3 of 5 channels"}}
  ```

- **`failed`**: the source could not be scanned at all. Send a reason.

  ```json
  {"tool": "record_source_check", "arguments": {"sourceId": "00000000-0000-4000-8000-000000000001", "result": "failed", "reason": "auth"}}
  ```

## Safe reasons

An incomplete or failed attempt requires one `reason` category:

| Reason | Use when |
| --- | --- |
| `auth` | Signing in failed or the session expired. |
| `permission` | Signed in, but the account lacks a permission for the scan. |
| `rate_limit` | The service throttled the scan. |
| `network` | The service could not be reached. |
| `no_access` | The inbox, workspace or project is not available to this check. |
| `timeout` | The scan ran out of time. |
| `other` | None of the above applies. |

An optional `note` of at most 200 characters may say what happened in plain
words, such as how far the scan got. The server rejects longer notes, line
breaks, links and addresses. Never put raw logs, API error bodies, secrets,
tokens, email addresses or message content in a note.

## Rules

- A failure is only the result of that attempt. Do not change tasks, task
  states or the source configuration because of it, and continue with the next
  source.
- A source disabled while the check runs still gets its result recorded.
- `source_deleted` or `source_not_found` means the source was deleted. Drop that
  result; do not retry it, create a replacement source or write the result
  elsewhere.
- When the check creates a task from a source, set the registry ID in
  `upsert_record.patch.sourceId`. Tasks keep this link when the source is later
  deleted, and the dashboard shows it as a deleted source with its last known
  name.
- Report per source what was recorded: result, reason and whether the last
  complete success moved.
