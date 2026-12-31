<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.7.1

Supervisor v0.7.1 is a dashboard patch release relative to v0.7.0: the Tags
section in the task detail is now compact, and each tag and its × are visibly
one control.

## Compact tags in the task detail

- **One row instead of a permanent form.** The “Tags” heading, the task's tags
  and “+ Add tag” share one row, which wraps when the tags need more space. The
  text field appears only when you add a tag. A task without tags shows just the
  heading and “+ Add tag”; viewers without `supervisor:write` see “No tags.”
- **Add a tag.** Choose “+ Add tag” and type in “New tag”, for example “Design”
  or “Waiting for client”. Pick one of the suggested existing tags, or press
  Enter or “Add tag” to save what you typed. The field stays open so that you
  can add another tag.
- **Return to the compact view.** Choose “Close” next to the field, or press
  Escape. Saved tags stay; text you have not added is discarded. While
  suggestions are shown, the first Escape closes only them. Opening a task
  always starts with the compact view.
- **Work with existing tags.** The label and the × inside its outline are two
  separate buttons. The label filters: it closes the detail and adds the tag to
  the task list filter. The × removes that tag from the current task only; other
  tasks keep it. Neither needs the text field to be open. A tag that is in the
  current filter has a highlighted outline.
- **Viewers without `supervisor:write`** can still filter by a label, but see no
  × and no “+ Add tag”.

In Czech the controls are “Tagy”, “+ Přidat tag”, “Nový tag” and “Zavřít”. The
tag rules, the tag filter and the tags in the task list are unchanged; see
[Tags on the dashboard](docs/mcp-contract.md#tags-on-the-dashboard).

## What's new for agents

After the instance reports v0.7.1, nothing changes in how you work with it. The
change is only in the dashboard's task detail.

- Offer: “Tags in the task detail now fit in one row. Open a task, choose ‘+ Add
  tag’ and try a tag such as ‘Waiting for client’; then click its label to see
  every open task with that tag. If you tell me which tasks belong together, I
  can tag them for you first.”
- If you guide someone in the dashboard: the text field is behind “+ Add tag”,
  and “Close” or Escape returns to the compact view. Clicking a label filters
  the task list; only the × inside its outline removes the tag, and only from
  the current task.
- Agent behavior and workflow changes: none. The
  [Supervisor skill](skills/supervisor/SKILL.md) is unchanged; keep editing tags
  as described in [Task tags](skills/supervisor/SKILL.md#task-tags).
- MCP contract changes: none. No tools, arguments, results or errors change.

Upgrade requirements:

- Upgrade the instance to get the compact section; see [Upgrade](#upgrade).
  There are no new prerequisites.
- Storage: none. No tables, columns or indexes are added or changed, no
  migration runs and existing tags are not rewritten.
- Permissions: none. No capabilities or token permissions are added or changed;
  editing tags still uses the existing `supervisor:write`.
- Configuration: none. No configuration keys or infrastructure resources are
  added or changed.
- From v0.7.0, no MCP reconnection or skill reinstall is needed. From an earlier
  version, also follow the upgrade requirements in the notes of the releases in
  between, including v0.7.0.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.
