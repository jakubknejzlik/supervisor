<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->

# Supervisor v0.5.1

Supervisor v0.5.1 is a dashboard patch release with two fixes relative to
v0.5.0: the newer-version notice now reaches installations that are one or more
releases behind, and Settings in the header is an icon-only gear.

## Dashboard fixes

- **Newer-version notice on older installations.** The release check cached
  successful release metadata for 12 hours, so an installation that had just
  read the previous latest release could miss a newly published one for up to
  12 hours. Successful metadata is now cached for 15 minutes, so a newly
  published stable release appears within 15 minutes on the next page load.
  Cached entries that would outlive the current 15-minute maximum, such as one
  written by an earlier version with the 12-hour policy, are ignored after the
  upgrade. Negative caching (15 minutes for a missing release or invalid
  metadata, 5 minutes for other failures), the two-second limit and the
  contents of the outbound request are unchanged; see
  [Update check and privacy](docs/releases.md#update-check-and-privacy).
- **Icon-only Settings gear.** The header Settings button now shows only its
  gear icon on every screen width, as a square 44 × 44 target, instead of a
  gear with a text label. It keeps the same localized accessible name and
  tooltip (“Settings” in English, “Nastavení” in Czech) and still opens the
  Settings drawer.

## What's new for agents

After the instance reports v0.5.1, nothing changes in how you work with it.

- User-visible changes only: the dashboard update notice now appears on an
  installation that is behind the latest stable release within 15 minutes of
  that release's publication, and Settings is an icon-only gear with the same
  localized accessible name and tooltip.
- Offer: “Once your instance runs v0.5.1, the dashboard tells you about a new
  stable release within 15 minutes of its publication, and I can help you read
  its notes and follow the upgrade instructions. Settings is the gear in the
  header.”
- Workflow changes: none. No MCP tools, arguments, results or errors change,
  and the [Supervisor skill](skills/supervisor/SKILL.md) and its workflows are
  unchanged. If you guide someone to Settings, point to the gear icon in the
  dashboard header; its accessible name is still “Settings”.

Upgrade requirements:

- Upgrade the instance; see [Upgrade](#upgrade). No storage change and no
  migration: no tables, columns or indexes are added or changed.
- No configuration keys, token permissions or capabilities are added or
  changed, and no MCP reconnection or skill reinstall is needed.
- The faster notice depends on the installed version: an installation still
  running v0.5.0 or earlier keeps its 12-hour cache of successful metadata
  until it is upgraded.

## Upgrade

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Updates remain
operator-run. Node 22+ and Bun 1.4.3 are unchanged.
