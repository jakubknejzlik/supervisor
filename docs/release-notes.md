<!-- Published as the GitHub release body. Relative links such as docs/setup.md resolve against the repository root at the release tag, not against this docs/ directory. -->
# Supervisor v0.2.0

Supervisor v0.2.0 adds deadlines, task relationships and optional private
attachments, with clearer task status, evidence and filtering. These changes
are relative to v0.1.0.

## Tasks and dashboard

- Add date-only task deadlines, sort by due date, and see Due soon and Overdue
  indicators in the deployment's display timezone. Tasks waiting on you stay
  first; completed tasks have no deadline warning.
- See lifecycle state separately from who last checked a task and the check
  result. Task details show typed Related to, Blocks and Is blocked by links.
- Organize source links into named groups and provide explicit evidence for the
  next action, including missing or not-relevant evidence.
- Use filters above category tabs, with counts reflecting the active filters.
  Empty category tabs are hidden and the redundant results-count line is removed.
  Category fallback groups normalize agent/project spelling variants without
  rewriting records; explicit categories keep their exact labels.
- Improved filter-arrow spacing, a localized Sign out link, and a cleaner footer
  that retains the application build information but omits the internal data
  source revision.

## Optional private attachments

- Attach files to tasks and list, link, unlink or download them with authenticated
  access. Task details preview PNG, JPEG, WebP and email (EML); PDFs are
  download-only. Uploads accept regular files up to 2 MiB.
- The dedicated OAuth uploader adds `supervisor login`, `supervisor upload` and
  `supervisor logout`, with private local token storage and retry receipts.
  Logout clears local credentials only; revoke Access grants separately.
- Storage is opt-in and off by default. Provisioning adds a private R2 bucket;
  disabling the feature retains its bucket, binding, links and data. A fail-closed
  deployment guard prevents accidentally removing an existing attachment binding.
  See [attachment setup](docs/setup.md#optional-attachment-storage) and the
  [uploader guide](docs/uploader.md). Live uploader OAuth qualification remains
  pending; local integration tests do not establish hosted compatibility.

## Setup and integrations

- Setup checks Node, pinned Bun, bunx and workers.dev registration before install
  or infrastructure commands, reports actionable phase failures, and documents
  recovery after a partial deployment. Preserve the existing directory, stage,
  private configuration and receipt when resuming; review the new plan.
- Native Codex MCP callbacks are supported through exact loopback callback URLs.
  The callback helper runs independently of infrastructure configuration.
  See [Codex setup](docs/setup.md#native-codex).
- Documented Passkeys enrollment with One-time PIN fallback uses an existing
  Cloudflare IdP and the deployment's `allowedIdps` list. See
  [Passkeys setup](docs/setup.md#passkeys-with-one-time-pin).
- Separately configured relay integrations can mount the dashboard at a
  hostname-specific path through the Worker's `BASE_PATHS` JSON binding. Missing
  entries retain root behavior; prefixed dashboard hosts do not expose MCP.
  See [relay mounting](docs/single-host.md#mounting-behind-a-relay).
- Development smoke checks preserve existing local samples; CI and protected
  boundary checks are strengthened, including WebSocket close-timing diagnostics.
  The diagnostics do not change the production WebSocket protocol.

## What's new for agents

Agents can set `dueDate` with `upsert_record` (`YYYY-MM-DD`; `null` clears it),
maintain dependencies with `list_task_relationships`, `add_task_relationship`
and `remove_task_relationship`, and supply named source groups and separate
`nextAction.links` evidence. `delete_record` adds permanent, revision-checked
deletion: remove relationships and unlink attachments first; live upload
reservations block deletion. Reads require `supervisor:read`, writes require
`supervisor:write`. Discover the connected tool schemas and follow the
[MCP contract](docs/mcp-contract.md).

When attachments are enabled, additional tools are `upload_file`,
`list_task_files`, `attach_file` and `unlink_file`. Use the dedicated uploader for
file bytes; keep credentials and file content out of conversational tool calls.

Offer: “Would you like me to add deadlines to the tasks waiting on you and link
which tasks block the next step?” Obtain the dates and intended relationships,
read current records and revisions, apply the authorized changes, and read back
the result. Due-date sorting is a dashboard option, not an MCP list parameter.

On connection, compare the instance's MCP `initialize.serverInfo.version` with
stable release metadata and read that exact release's notes. Offer an available
upgrade before claiming its features are deployed; reconnect after upgrading.
Remember update offers and deployed-feature introductions separately. Report
feedback through repository Issues, searching for an existing report first and
including the application version and reproduction steps.

## Upgrade prerequisites and compatibility

Follow the [upgrade instructions](docs/releases.md#upgrade), preserving private
configuration, installation identity, state and backups. Setup does not perform
automatic upgrades. Keep Node 22+ and Bun 1.4.3. Setup now requires the account's
workers.dev subdomain to be registered; its read check uses the existing Workers
Scripts grant. Cloudflare R2 remains required for SST state even with attachments
off. Existing undated tasks need no manual data migration.

- Attachments require explicit `attachments.provisioned: true` and
  `attachments.enabled: true` in private deployment config. The existing R2
  Storage Write grant also manages the new application bucket and its disabled
  public domain; no new token permission is introduced. Once provisioned, retain
  `provisioned: true` and toggle only `enabled`. The guard performs zone, domain
  and Worker-settings reads and stops on identity or permission failures.
- The uploader additionally requires a `supervisor-uploader` entry in `mcpClients`
  with the exact callback `http://127.0.0.1:8791/callback`, added to the canonical
  MCP Access application's allowlist through the reviewed config/deploy path.
  Existing dashboard OAuth and legacy MCP callbacks are unchanged. Qualify the
  live OAuth flow before relying on it.
- Codex and Passkeys are optional: update exact callbacks or `allowedIdps` only
  when adopting them. Relay mounting is optional Worker binding configuration,
  not a new `basePath` key in private deployment config; retain matching Access
  audiences and relay routing. Standard root-hosted installs need no mount change.
- MCP gains the tools above and validates known fields more strictly: write
  valid HTTPS link groups, real date-only deadlines, and use relationship tools
  instead of writing the reserved `relationships` projection. With attachments
  enabled, `attachmentCount` is also reserved. Existing clients that previously
  used these extensible fields with other shapes must adjust their writes.
  Link-map patches replace the map rather than merging individual groups.
