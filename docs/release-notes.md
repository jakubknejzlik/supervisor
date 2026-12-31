<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.7.2

Supervisor v0.7.2 is a dashboard patch release relative to v0.7.1: a task whose
next action has no label no longer shows an empty badge below its source in the
task list.

## No empty next-action badge in the task list

- **What was wrong.** A task row shows the label of the task's next action as a
  badge below the source. When a next action was recorded without a label, the
  row still drew the badge, as a small colored shape with no text.
- **Absent or blank label.** If the label is absent, empty or only spaces and
  line breaks, the row now shows no badge in that place. No substitute text is
  added.
- **Meaningful labels.** A label such as “Review results” is shown as before, in
  the same place and with the same color, including the different color when the
  task is waiting on you. If a label is added or cleared while the dashboard is
  open, the badge appears or disappears with the live update.
- **Everything else in the row stays visible.** Task tags, “Handled by”, “On
  you”, “Next step owner” and the handoff indicators, such as “Sent, awaiting
  acceptance”, do not depend on the label.

For example, an open task “Prepare sample report” has the tag “Design” and a
next action with the owner “Sample reviewer”, a sent handoff and an empty label.
Its row shows “Design”, “Next step owner: Sample reviewer” and “Sent, awaiting
acceptance”, with no empty badge below the source.

## What's new for agents

After the instance reports v0.7.2, nothing changes in how you work with it. The
change is only in how the dashboard's task list shows a next action without a
label.

- Offer: “Tasks whose next action has no label no longer show an empty badge in
  the task list. Tell me the name of a task where you saw one, and I will read
  its record and tell you what its row should show now. I will not change the
  task.”
- To check, read the task with `get_record` and look at `nextAction.label`. If it
  is absent, `null`, empty or only whitespace, the row should have no
  next-action badge below the source; otherwise the badge shows the label. Ask
  the user to compare that with the row. This needs only `supervisor:read`: do
  not call `upsert_record` or `check_record`, and do not add a label just to test
  the display.
- Agent behavior and workflow changes: none. The
  [Supervisor skill](skills/supervisor/SKILL.md) is unchanged; keep recording a
  concrete `label` for each next action as described in
  [Next-action handoff and follow-up timing](docs/mcp-contract.md#next-action-handoff-and-follow-up-timing).
- MCP contract changes: none. No tools, arguments, results or errors change. A
  next action without a label is still accepted and returned as stored.

Upgrade requirements:

- Upgrade the instance to get the fix; see [Upgrade](#upgrade). There are no new
  prerequisites.
- Storage: none. No tables, columns or indexes are added or changed, no
  migration runs and existing records are not rewritten.
- Permissions: none. No capabilities or token permissions are added or changed.
- Configuration: none. No configuration keys or infrastructure resources are
  added or changed.
- From v0.7.1, no MCP reconnection or skill reinstall is needed. From an earlier
  version, also follow the upgrade requirements in the notes of the releases in
  between.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.
