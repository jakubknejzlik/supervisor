<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->
# Supervisor v0.2.1

Supervisor v0.2.1 is a patch release improving update visibility and the task
table's Links column.

## Dashboard improvements

- An available newer stable version now appears in a dismissible toast above
  the summary, showing the installed and available versions with Release notes
  and How to update links. It stays visible until manually dismissed.
- Dismissal is remembered in browser storage for that available version across
  reloads. A different newer version shows the toast again. If storage is
  unavailable, dismissal still works for the current page.
- A header update indicator remains available after the toast is dismissed,
  including after a reload. Activate it to reveal the same release notes and
  upgrade links. The footer notice and its links remain available too.
- The update controls include English and Czech labels, keyboard support and a
  polite screen-reader announcement. The header indicator fits narrow screens
  and both light and dark themes.
- Link-group shortcuts in the task table's Links column now stack vertically,
  left-aligned, with a small gap. Long names retain ellipsis truncation; the
  existing three-group limit and final +N button opening task details are unchanged.

## What's new for agents

- No agent tools, MCP contracts or configuration keys change in this release.
- Offer users: "I can help you check the available version from the header
  indicator and follow the upgrade instructions."
- Agent workflows are unchanged. The toast, header indicator and footer share
  the existing release response; there are no new release-check requests.
- No new upgrade prerequisites or data migrations apply when upgrading from
  v0.2.0. Existing update-check configuration continues to apply. Updates remain
  operator-run; the dashboard does not perform an automatic upgrade.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade).
