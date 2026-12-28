<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.7.0

Supervisor v0.7.0 adds shared task tags, edited in the task detail or through
MCP and used to filter the task list, and new `list_records` filters that give
an agent the open tasks, the tasks waiting on you and the recent changes
without reading the whole store. These changes are relative to v0.6.0.

## Task tags

- **Shared free-text labels.** A task can have any number of tags such as
  “Waiting for client” or “Design”, within the existing record and request size
  limits. There is no tag registry and nothing to set up: a tag exists while at
  least one task has it.
- **Tags are labels only.** They never affect a task's `state`, `category`,
  waiting signals, checks or supervision.
- **Editing in the task detail.** Users with `supervisor:write` add and remove
  tags in the task detail; removing a tag from one task keeps it on the others.
  Typing suggests existing tags that contain the text, ignoring case and
  accents. Viewers without `supervisor:write` see and filter by tags but get no
  editing controls. If the task changed in the meantime, nothing is saved and
  the detail shows the current tags, so the edit can be repeated.
- **Case-insensitive deduplication.** “Design” and “design” are one tag, stored
  once per task with the first spelling sent; accents distinguish tags. When
  tasks spell a tag differently, the dashboard shows the most frequent spelling
  and reuses it when the tag is added. Stored spellings are not rewritten.
- **Validation.** Each tag is trimmed, must contain a visible character, has at
  most 64 characters and cannot contain control characters.

## Filter by tag on the dashboard

- **Click to filter.** Clicking a tag in the task list or the task detail adds
  it to the tag filter. “Filter by tag” lists all tags and “Untagged” (“Bez
  tagu” in Czech), and each selected tag can be removed on its own.
- **Any selected tag matches.** Selecting several tags shows the tasks with at
  least one of them. “Untagged” adds the tasks without tags, and an empty
  selection includes all tasks.
- **Combines with other filters.** The tag filter combines with search, the
  category tabs and the other task filters. Completed tasks still need
  “Include completed”.
- **Counts.** Each tag and “Untagged” show their number of tasks under the
  other current filters, and the category tabs count the results of the tag
  filter.
- **Kept in the URL.** The URL has one `tag` parameter per selected tag and
  `untagged=1`. The selection survives reloads and live updates, also when no
  task has the tag anymore, until it is removed or filters are cleared.

See [Task tags](docs/mcp-contract.md#task-tags).

## Open tasks and tasks waiting on you through MCP

`list_records` accepts three new optional filters:

- **`open: true`** omits records whose `state` is `done`, the same rule
  `list_supervision_items` uses. Records without a `state`, and any other state,
  count as open.
- **`waitingOnYou: true`** returns only records requested from the authenticated
  caller, the same set as the dashboard's “On you” for the same viewer.
  `requestedFrom` is matched against the verified identity; `done`, `paused`,
  `deferred` and `backlog` suppress requests, and free text such as `waitingOn`
  or `nextAction.who` is never used.
- **`updatedSince`** returns only records whose `updatedAt` is at or after an
  ISO 8601 instant with `Z` or a UTC offset. A date without a time, a time
  without an offset or an impossible date returns `invalid_arguments`.

`false` or omission applies no filter. The filters combine with each other and
with `prefix`, `category`, `sourceId` and `withoutSource`, are applied before
`limit` and keep ID order. They only read: no record, audit row or store version
is written. Calls without them return the same results as before.

See [Open records and records waiting on you](docs/mcp-contract.md#open-records-and-records-waiting-on-you).

## Agent skill

The [Supervisor skill](skills/supervisor/SKILL.md) gains
[Task tags](skills/supervisor/SKILL.md#task-tags) and uses the new
`list_records` filters to find current work.

## What's new for agents

After the instance reports v0.7.0, find current work with the `list_records`
filters instead of reading the whole store, and add, remove or clear task tags
when the user asks.

Offer: “I can show you just the open tasks that wait on you, or only what
changed since we last looked. I can also tag your tasks, for example ‘Waiting
for client’ or ‘Design’, so that you can filter the dashboard by them. Tell me
which tasks to tag and how.”

Workflow changes:

- **Find current work**: send `open: true` for tasks that are not `done`, and
  `waitingOnYou: true` for those requested from your verified identity. Do not
  list every record and filter it client-side, and do not infer who is waiting
  from free text:
  `{"tool": "list_records", "arguments": {"open": true, "waitingOnYou": true, "limit": 100}}`
- **Read only the changes**: send `updatedSince` with the time of your previous
  pass, always with `Z` or a UTC offset. Without `open: true` the result also
  includes tasks completed since then:
  `{"tool": "list_records", "arguments": {"updatedSince": "2026-03-10T13:00:00+01:00", "limit": 100}}`
- **Read tags**: `get_record` and `list_records` return the stored list in
  `data.tags`, with the record's `rev`. There is no tag filter in
  `list_records`; filtering by tag is a dashboard function.
- **Edit tags by read-modify-write**: a write replaces the whole list. Read the
  record, apply the edit to its current list and send the complete new list as
  `upsert_record.patch.tags` with its `rev` as `expectedRev`. Omitting `tags`
  preserves them. For a task at `rev` 4 with the tags `["Design"]`:
  - **Add** a tag: the current list plus the new tag.
    `{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 4, "patch": {"tags": ["Design", "Waiting for client"]}}}`
  - **Remove** a tag: the current list without it; other tasks keep the tag.
    `{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 5, "patch": {"tags": ["Waiting for client"]}}}`
  - **Clear** all tags: `[]` (or `null`).
    `{"tool": "upsert_record", "arguments": {"id": "example:task-1", "expectedRev": 6, "patch": {"tags": []}}}`
- **Conflicts**: a stale edit returns `rev_conflict` and changes nothing. Read
  the record again, apply the edit to its current list and retry; never resend
  the old list with the new revision, because that would drop someone else's
  tags. An invalid list returns `invalid_arguments` and also changes nothing.
- **Reuse existing spelling**: case variants are one tag, so use the spelling
  already used on other tasks.
- **Do not read meaning into tags**: a tag never replaces or changes `state`,
  `category`, `waitingOn` or supervision. “Waiting for client” as a tag does not
  mark a task as waiting; change the state separately when the user asks.
- **Older records** need no change: records without `tags`, or with an unusable
  stored value, count as untagged. Do not add empty lists to them.
- Follow [Task tags](skills/supervisor/SKILL.md#task-tags) in the skill for the
  full steps.

Upgrade requirements:

- Upgrade the instance first; see [Upgrade](#upgrade). The `list_records`
  filters and the tag rules and dashboard controls need v0.7.0.
- MCP filters: refresh or reconnect the existing MCP connection so it discovers
  the new `list_records` arguments. A connection whose `list_records` schema
  lacks `open`, `waitingOnYou` and `updatedSince` is stale.
- Task tags: no schema refresh is needed. The advertised `upsert_record` input
  schema is unchanged; the store validates `tags` on write. No MCP tools are
  added or removed.
- Reinstall the complete `skills/supervisor` directory from the v0.7.0 package
  so the updated skill is present.
- Storage: none for either change. No tables, columns or indexes are added or
  changed, and no migration runs. `tags` is stored in the existing record data
  and existing records are not rewritten. The filters only read.
- Configuration: none for either change. No configuration keys or
  infrastructure resources are added or changed.
- Permissions: no capabilities or token permissions are added or changed. The
  filters use the existing `supervisor:read`. Editing tags, through MCP or in
  the dashboard, uses the existing `supervisor:write`, so everyone who already
  has it can edit tags after the upgrade.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.
