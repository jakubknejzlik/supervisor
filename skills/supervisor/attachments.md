# Supervisor attachment workflow

This is the detailed workflow for attaching files to Supervisor tasks. It is part
of the [Supervisor skill](SKILL.md); keep the shared MCP rules there and the
attachment procedure here. All IDs, names and addresses below are synthetic.

Attachments let a reviewer inspect material directly in the dashboard: the task's
**Attachments** section lists linked files, previews PNG, JPEG and WebP images and
EML email messages, and offers every file as a download. Files are private to the
deployment; there is no public link.

## When to attach

Attach a file only when the reviewer needs that exact material to decide or
verify something on the task, for example:

- a saved email message (`message/rfc822`) that the user must approve or answer;
- a screenshot or mockup (`image/png`, `image/jpeg` or `image/webp`) for visual
  review.

Do not attach:

- secrets, tokens, cookies, credentials, key files or configuration that holds
  them, including inside screenshots or logs;
- private customer or personal data that the review does not need; redact or
  crop it first, or describe it in the task instead;
- files that are not needed for the review, such as whole folders, build output
  or copies "for reference". Link the source location in the record instead.

If the user has not authorized sharing a file with everyone who can read the
task, ask first. Attaching never widens the agent's authorized task scope.

## Check that attachments are enabled

Attachments are opt-in per deployment. They are enabled for your connection only
when tool discovery lists all four attachment tools: `upload_file`,
`attach_file`, `unlink_file` and `list_task_files`. Mutations need
`supervisor:write`; `list_task_files` needs `supervisor:read`.

When the tools are absent, do not attach anything:

- Say that attachments are not available on this connection. If the operator
  says they were just enabled, the connection's tool list is stale: ask the user
  to refresh or reconnect the same MCP connection, then discover tools again.
- Do not substitute the file: never paste its content, base64 or a private local
  path into the record's status, links or any other record field.
- Do not write that a file is attached. If the review needs the file, record
  that it still has to be shared another way and leave the decision to the user.

## Upload a file

An upload stores the file and links it to one existing task in the same
operation. Create or confirm the task first; an unknown task fails with
`record_not_found`. Set the content type explicitly, because previews depend on
it and nothing is inferred from the file name.

**With a shell, prefer the uploader CLI** from the same release as the
deployment. It reads the file, computes the size and SHA-256, encodes the
content and retries with a persisted key. It uses its own OAuth login as the
human user:

```sh
export SUPERVISOR_SERVER='https://supervisor.example.invalid/mcp'
supervisor login
supervisor upload ./approval-request.eml --task example:review-email --content-type message/rfc822
```

If the uploader command is not installed, prefix each command with
`npx --yes --package "$SUPERVISOR_RELEASE" --`, where `SUPERVISOR_RELEASE` is
the release package the operator installed. The upload prints one JSON receipt `{file, taskIds, version}`. Success means
`file.state` is `ready` and `taskIds` contains the task.

**Without the CLI**, call `upload_file` directly. Send the whole file in one call:
`dataBase64` is standard padded base64 without line breaks, `size` is the exact
byte count and `sha256` the lowercase hex digest of those bytes. Use a fresh
UUID as `idempotencyKey` for each new upload and keep it for retries:

```json
{"tool": "upload_file", "arguments": {"taskId": "example:review-email", "name": "approval-request.eml", "contentType": "message/rfc822", "size": "<exact byte count>", "sha256": "<64 lowercase hex digits>", "idempotencyKey": "<new UUID>", "dataBase64": "<padded base64 of the file>"}}
```

The result has the same receipt shape plus `operationId`. Keep `file.id`; it is
the only handle for reusing or unlinking the file. Uploading the same bytes
again creates a separate file, so reuse instead.

## Reuse a file on more tasks

One file can be linked to several tasks. To show an already uploaded file on
other tasks, call `attach_file` with its `file.id` and the target `taskIds`.
Obtain the ID from the upload receipt or from `list_task_files` on a task that
already shows the file. Use a fresh UUID as `idempotencyKey` for each new
operation:

```json
{"tool": "attach_file", "arguments": {"fileId": "<file.id from the receipt>", "taskIds": ["example:release-approval"], "idempotencyKey": "<new UUID>"}}
```

Every listed task must exist, or nothing is linked (`record_not_found`). Linking
a task that already shows the file changes nothing. The receipt's `taskIds`
lists every task the file is linked to now.

## Unlink without deleting a shared file

`unlink_file` removes exactly one task/file link. It never deletes the file
while another task still links it:

```json
{"tool": "unlink_file", "arguments": {"fileId": "<file.id from the receipt>", "taskId": "example:review-email", "idempotencyKey": "<new UUID>"}}
```

- `removed` is `true` when a link was removed and `false` when there was none.
- The receipt's `file.state` stays `ready` while `taskIds` is not empty.
- After the last link is removed, `file.state` becomes `tombstoned`: the file
  disappears from every task and is purged after a retention period. To keep it,
  link it again with `attach_file` before then. There is no tool that deletes a
  file directly.
- `delete_record` fails with `record_has_attachments` until every file of that
  task is unlinked.

## Limits

These limits are enforced by the worker. Values outside them fail with
`invalid_arguments` before anything is stored.

| Limit | Value | Enforced by |
| --- | --- | --- |
| `upload_file.size` | 1 to 2,097,152 bytes | `MAX_FILE_BYTES` in `apps/worker/src/attachments.ts` |
| `upload_file.name` | 1 to 255 characters, without `/`, `\`, control characters, `.` or `..` | `uploadArguments` in `apps/worker/src/store.ts` |
| `upload_file.contentType` | 1 to 127 characters, lowercase `type/subtype` without parameters | `uploadArguments` in `apps/worker/src/store.ts` |
| `upload_file.taskId` | 1 to 200 characters | `uploadArguments` in `apps/worker/src/store.ts` |
| `attach_file.taskIds` | 1 to 100 distinct task IDs | `attachArguments` in `apps/worker/src/store.ts` |
| `list_task_files.limit` | 1 to 100 files per page, default 100 | `listFilesArguments` in `apps/worker/src/store.ts` |
| `list_task_files.cursor` | 1 to 512 characters | `listFilesArguments` in `apps/worker/src/store.ts` |
| MCP request body | 4,194,304 bytes | `DEFAULT_MAX_REQUEST_BODY_SIZE` in `@modelcontextprotocol/sdk/server/requestBody.js`, applied by `readRequestBody` in `apps/worker/src/worker.ts` |

There is no chunked, multipart or resumable upload: one `upload_file` call
carries the whole file, and its base64 encoding of at most 2,097,152 bytes fits
in one request body. A file over the size limit fails with `invalid_arguments`
(HTTP 413); split or shrink the material instead of trying to send parts.
`upload_file` inside a JSON-RPC batch fails with `upload_batch_unsupported`;
send it as a single request. A `size` or `sha256` that does not match the
decoded bytes fails with `content_mismatch`.

## Read back after every change

After every upload, link or unlink, call `list_task_files` for each affected task
and report what it actually returns, not what you sent:

```json
{"tool": "list_task_files", "arguments": {"taskId": "example:release-approval"}}
```

The result is `{files, nextCursor, version}` and contains only files in state
`ready`. Follow `nextCursor` until it is `null` before saying a file is absent:

```json
{"tool": "list_task_files", "arguments": {"taskId": "example:release-approval", "limit": 100, "cursor": "<nextCursor from the previous page>"}}
```

Confirm that the expected `file.id` is present on each linked task and absent
from each unlinked one. A principal without `supervisor:read` cannot read back;
then report the receipt as the only evidence and say that readback was not
possible.

## Failed or incomplete uploads

Only a `ready` receipt followed by a successful readback means the file is
attached. Until then:

- Do not write a status, link or note that says or implies the file is attached
  or ready for review, and do not ask the user to review it.
- On `upload_pending`, `lease_held` (wait `retryAfter` milliseconds first),
  `lease_expired` or `fenced`, the result is unknown, not failed. Repeat the
  identical call with the same `idempotencyKey`, or rerun the same CLI command;
  a retry never creates a second file. Do not change any argument.
- On `idempotency_conflict`, the key was already used with other arguments. Stop
  and check the arguments; never force a key onto changed metadata.
- On `invalid_arguments`, `content_mismatch` or `upload_batch_unsupported`, fix
  the request as described in [Limits](#limits) and start a new upload with a
  new key. On `record_not_found`, confirm the task ID. On `insufficient_scope`,
  report the missing capability.
- On `reservation_expired` or `upload_expired`, the retry window has passed;
  start a new upload with a new key.
- On `file_not_found` or `file_deleting` from `attach_file` or `unlink_file`, the
  file can no longer be linked. Upload it again if the review still needs it.

Tell the user plainly what did not happen. If the task should record it, update
it with a revision check (`upsert_record`) and a factual status such as
"Attachment not uploaded yet (upload_pending); the review file is not available
in the dashboard.", then read the record back. Include the error code but never
file content, base64, hashes of private content or local paths. After a later
successful upload and readback, replace that status with the actual state.
