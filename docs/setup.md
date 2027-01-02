# Setup and runtime configuration

For a first installation, follow the recommended sequence in
[Install Supervisor and connect MCP](#install-supervisor-and-connect-mcp). This page is the full reference.

## Install Supervisor and connect MCP

This is the recommended first installation of a self-hosted Supervisor instance.
Follow the steps in order. Each step uses the existing release installer, private
configuration and diagnostics; [setup](setup.md) remains the complete reference
for every option. Repository development (local dev server, tests, builds) is
separate: see [README](../README.md#repository-development) and
[local development](setup.md#local-development-advanced).

All hostnames, emails and IDs below are reserved examples. Replace them privately
and never paste a token, cookie, authorization code or customer data into
commands, configuration or reports.

### 1. Check prerequisites

You need:

- Node 22 or newer and **Bun 1.4.3**, with `bun` and `bunx` on PATH. Bun is
  required even when starting the installer with npx.
- A Cloudflare account with Workers, SQLite Durable Objects and R2 enabled, and
  a registered workers.dev subdomain.
- An active Cloudflare DNS zone in that account and an unused hostname strictly
  below it, for example `supervisor.example.com`.
- An enrolled Zero Trust organization with a tested identity provider (email
  one-time PIN is enough) and the admin's actual IdP login email.
- A scoped API token with the [minimal deployment token](setup.md#minimal-deployment-token)
  permissions, available as `CLOUDFLARE_API_TOKEN` from your secret manager or
  entered at the installer's hidden prompt.

```sh
node --version
bun --version
bunx --version
```

The installer repeats these checks and every Cloudflare prerequisite read before
any install or deployment work. See [one-command setup](setup.md#one-command-self-hosted-setup).

### 2. Select a pinned release

Install only from a versioned release asset, never from a branch, a Git URL or a
`latest` download. Open the repository's Releases page, choose a **stable**
`vX.Y.Z` release (not a prerelease) and pin its exact version. To see the newest
stable version, read its metadata:

```sh
curl -fsSL https://github.com/example-owner/supervisor/releases/latest/download/latest.json
```

Copy its `version` into the pin and use that pin for every command in this guide.
Replace `example-owner/supervisor` with the repository you install from.

```sh
SUPERVISOR_VERSION='X.Y.Z'   # replace with the chosen stable version
SUPERVISOR_RELEASE="https://github.com/example-owner/supervisor/releases/download/v${SUPERVISOR_VERSION}/supervisor-${SUPERVISOR_VERSION}.tgz"
```

The asset's `release-manifest.json` records repository, tag, version and commit;
setup copies it into the project. Later upgrades are manual: see
[releases](releases.md#upgrade).

### 3. Review the configuration and safe defaults

Setup asks only for the hostname and admin email (plus `--account` or `--idp`
when the choice is ambiguous). It writes the private project configuration
`deploy.config.json` (mode 0600) with these values:

| Setting | Value written by setup | Why it is safe |
| --- | --- | --- |
| `hostname` | The hostname you enter | Single-host mode: dashboard at `https://<host>/`, MCP at `https://<host>/mcp`. |
| `principals` | The admin email with `supervisor:read` and `supervisor:write` | Only configured humans pass Access and the Worker capability check. |
| `allowedIdps` | The selected existing IdP | No IdP is created or copied. |
| `mcpClients` | `chatgpt` with `connectorCallbackPattern: true` | Registers new ChatGPT connectors; other clients need an exact entry. |
| `updateCheck.repository` | The release manifest's repository | Read-only release notice; set `updateCheck.enabled: false` to disable. |
| `stage` | `production` | Retains resources and enables removal protection. |
| Session and token lifetimes | `24h` session, `336h` OAuth grant, `15m` access token | Documented defaults. |
| `attachments` | Omitted (off) | No attachment bucket, binding or tools. Enable later in [step 7](#7-optional-enable-attachments). |

The installer never saves the API token. Keep `deploy.config.json`,
`.supervisor-project.json` and `.sst` private and backed up. All fields and
limits are in the [deployment configuration reference](setup.md#deployment-configuration-offline-checked-implementation).

### 4. Plan and deploy with setup

Run the installer from the pinned release. It checks prerequisites, creates the
project, installs the locked dependencies, builds and **always shows
`sst diff` before deploying**:

```sh
npx --yes --package "$SUPERVISOR_RELEASE" -- supervisor setup --dir ./supervisor-project
# Or:
bunx --package "$SUPERVISOR_RELEASE" supervisor setup --dir ./supervisor-project
```

Review the displayed plan; a first deployment contains only Created operations.
Type `deploy` to apply it. For a non-interactive run, add
`--hostname`, `--email` and the explicit consent flag `--yes-plan-reviewed`; omit
that flag for a plan-only run. On success setup prints:

```text
Dashboard: https://supervisor.example.com/
MCP: https://supervisor.example.com/mcp
Sign in with the configured admin email through Cloudflare Access.
```

followed by connector and backup reminders. Keep this output: the `MCP:` line is
the canonical MCP URL. On failure, setup prints `Setup failed [phase]`, a
redacted cause and a `Log:` path. Fix the cause and rerun the same command with
the same `--dir`; see [setup troubleshooting](setup.md#setup-troubleshooting).

### 5. Verify the dashboard and the MCP endpoint

New custom domains can take a few minutes before DNS and TLS answer.

1. Open the `Dashboard:` URL in a browser. Access asks you to sign in; use the
   configured admin email through the selected IdP. The dashboard loads with no
   records on a new installation.
2. Probe the MCP endpoint anonymously. It must answer 401 with a
   `resource_metadata` challenge:

   ```sh
   curl -sS -o /dev/null -D - -X POST https://supervisor.example.com/mcp | grep -i '^www-authenticate'
   ```

   Fetch the exact `resource_metadata="<url>"` value from that header. Its
   `resource` field must equal `https://supervisor.example.com/mcp`, including
   `/mcp`. An anonymous 401 or metadata response proves routing only, not an
   authorized read. More probes: [after deploying](setup.md#after-deploying).

### 6. Register the canonical MCP connection

#### Find the URL

The canonical MCP URL is the dashboard origin plus `/mcp`:
`https://<hostname>/mcp`, with no trailing slash, query or other path. It is the
setup `MCP:` line, the `hostname` field in `deploy.config.json`, and the stack's
`mcpUrl` output. Do not use the dashboard root, a `legacyMcpHostname`, or a
workers.dev URL.

#### Register or refresh

Add one connection with that exact URL in your MCP client:

- ChatGPT: create a connector with the MCP URL. Setup already enabled
  `connectorCallbackPattern`.
- Claude: setup does not add Claude. Add the `claude` entry with both Claude
  callbacks first and deploy it through the [callback update path](setup.md#existing-deployment-callback-updates);
  see [Claude connector](setup.md#claude-connector).
- Codex or another client: add its exact callback entry first and deploy
  it through the [callback update path](setup.md#existing-deployment-callback-updates);
  see [exact MCP callbacks](setup.md#exact-mcp-callbacks) and [native Codex](setup.md#native-codex).

The client opens your Access team login. Sign in with a configured principal and
approve consent. To **refresh** an existing connection, reconnect or refresh that
same connection in the client (or start a new client session) so it repeats MCP
tool discovery. Do not add a second connection with another URL.

#### Recognize an old connection

The server lists tools for each request, but clients keep the tool list they
discovered when they connected. A connection is stale or points elsewhere when:

- its tool list lacks tools that this release lists below, such as
  `list_task_relationships` after an upgrade or `list_task_files` after enabling
  attachments; or
- its MCP `initialize` `serverInfo.version` differs from `SUPERVISOR_VERSION`; or
- its URL is not exactly `https://<hostname>/mcp`.

Refresh it as above. If it still presents only its previous tools, remove it and
register the canonical URL again.

The current tools are:

<!-- install-guide:tools -->
```text
list_records, get_record, upsert_record, delete_record, check_record, get_audit,
list_task_relationships, add_task_relationship, remove_task_relationship,
list_supervision_items, list_sources, record_source_check, start_source_handoff,
create_source, update_source, match_request
```

With attachments enabled, the same connection additionally lists:

<!-- install-guide:attachment-tools -->
```text
upload_file, attach_file, unlink_file, list_task_files
```

#### Verify with a read-only call

Ask the client to call `list_records` with these read-only arguments:

```json
{"limit": 1}
```

The tool result is a JSON array: `[]` on a new installation, or one record. That
is an authorized read through the canonical connection. Login success, a listed
connector, an anonymous 401 or protected resource metadata are not reads. Then,
optionally, write and read back a revisioned sample as described in
[connect a client and verify](setup.md#connect-a-client-and-verify).

### 7. Optional: enable attachments

Attachments are opt-in and off by default. They need:

- Single-host mode on the canonical `https://<hostname>/mcp`. Split mode and the
  legacy MCP host never list attachment tools.
- R2 enabled in the account (already a setup prerequisite) and the existing
  **Workers R2 Storage Write (Edit)**, Workers Scripts Write, Zone Read and Access:
  Apps and Policies Write grants. No new token permission is needed.
- A human principal with `supervisor:write` to upload and `supervisor:read` to
  list and preview.

#### Configure and deploy

In the project's `deploy.config.json`, add the private attachment bucket and the
dedicated uploader client, keeping every existing field and client:

<!-- install-guide:attachments-config -->
```json
{
  "attachments": { "provisioned": true, "enabled": true },
  "mcpClients": [
    { "client": "chatgpt", "connectorCallbackPattern": true },
    { "client": "supervisor-uploader", "callbackUris": ["http://127.0.0.1:8791/callback"] }
  ]
}
```

`provisioned` creates a protected, retained R2 bucket with r2.dev disabled and
binds it to the Worker; `enabled` exposes attachment routes and tools. Once
provisioned, keep `provisioned: true`; to switch the feature off later set only
`enabled: false`. See [optional attachment storage](setup.md#optional-attachment-storage).

A changed config no longer matches the setup receipt, so deploy it with the
reviewed manual path from the project directory instead of rerunning setup:

```sh
cd ./supervisor-project
export SUPERVISOR_CONFIG="$PWD/deploy.config.json"
export CLOUDFLARE_DEFAULT_ACCOUNT_ID="$(node -p "require('./.supervisor-project.json').accountId")"
export SUPERVISOR_BUILD_COMMIT="$(node -p "require('./release-manifest.json').commit")"
# CLOUDFLARE_API_TOKEN comes from your secret manager, never from this file.
bun run build
bunx --no-install sst diff --stage production
# Review: the bucket, its disabled r2.dev control, the Worker binding and the
# MCP Access allowlist change. Then deploy explicitly.
bunx --no-install sst deploy --stage production
```

#### Refresh the connection

After this deployment, **refresh the canonical MCP connection** (step 6) and
reload the dashboard. The connection must now list the four attachment tools.
Refresh again whenever `enabled` changes.

#### Smoke check with a synthetic file

1. Through the connection, create a synthetic task:

   ```json
   {"id":"install:attachment-smoke","expectedRev":0,"patch":{"name":"Synthetic attachment smoke test"}}
   ```

   (`upsert_record`; the result shows rev 1.)
2. Create a small synthetic email and upload it with the uploader CLI from the
   same pinned release. Login opens the browser for Access once.

   <!-- install-guide:smoke-file -->
   ```sh
   printf 'From: Synthetic Sender <sender@example.invalid>\r\nTo: recipient@example.invalid\r\nSubject: Supervisor attachment smoke test\r\nDate: Sat, 01 Jan 2000 12:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSynthetic smoke test body.\r\n' > supervisor-smoke.eml
   export SUPERVISOR_SERVER='https://supervisor.example.com/mcp'
   npx --yes --package "$SUPERVISOR_RELEASE" -- supervisor login
   npx --yes --package "$SUPERVISOR_RELEASE" -- supervisor upload ./supervisor-smoke.eml \
     --task install:attachment-smoke --content-type message/rfc822
   ```

   The upload prints one JSON receipt with `file.state: "ready"` and
   `taskIds: ["install:attachment-smoke"]`.
3. List it through the connection with `list_task_files`:

   ```json
   {"taskId":"install:attachment-smoke"}
   ```

   The result's `files` contains `supervisor-smoke.eml` with the receipt's `id`.
4. In the dashboard, open the **Synthetic attachment smoke test** task. Its
   **Attachments** section lists the file; select **Preview** and confirm the
   subject *Supervisor attachment smoke test* and the synthetic body appear.

Uploader details and errors: [OAuth uploader CLI](uploader.md).

### 8. Diagnostics

| Symptom | Cause | Corrective action |
| --- | --- | --- |
| Client reports no OAuth/discovery, or receives a 302 or HTML login page | Wrong path: dashboard root, trailing slash or another path | Use exactly `https://<hostname>/mcp`; the anonymous probe in step 5 must return 401 with `resource_metadata`. |
| DNS, TLS or connection failure | Wrong host, or a new domain still propagating | Compare with `hostname` in `deploy.config.json` and the setup `MCP:` line; wait for a new domain, then retry. |
| Metadata `resource` is the host root, or uploader `resource_mismatch` | A guessed well-known path instead of the challenge link | Follow the exact `resource_metadata` URL from the 401 header. |
| Claude: `Couldn't register with Supervisor sign-in service. You can try again, or if its provider gave you a client ID, enter it in the connector's advanced settings.` | Claude's client registration failed; the known cause is a Claude callback missing from `mcpClients` | Add the `claude` entry with both callbacks from [Claude connector](setup.md#claude-connector) and deploy via the [callback update path](setup.md#existing-deployment-callback-updates). Leave the client ID in advanced settings empty. |
| Access `Redirect URI not allowed by application configuration` | Client callback not in `mcpClients` | Add the exact `redirect_uri` to that client's `callbackUris` and deploy via the [callback update path](setup.md#existing-deployment-callback-updates). |
| Access refuses the login | Email not in `principals` or IdP not in `allowedIdps` | Sign in with the configured IdP login email, or correct the config and deploy. |
| HTTP 403 `{"error":"forbidden"}` | The connection's Access session belongs to another app or host | Refresh or re-register the connection at the canonical URL. |
| Tool result `{"error":"insufficient_scope"}` | The principal lacks `supervisor:read` or `supervisor:write` | Add the capability to that principal and deploy. |
| Newer tools missing, but `serverInfo.version` is current | Stale tool discovery | Refresh the connection (step 6). |
| Newer tools missing and `serverInfo.version` is older | Connected to another instance, or the release is not deployed | Check the URL and the project's `release-manifest.json` version. |
| No attachment tools, no **Attachments** section, or uploader `attachments_disabled: attachments not enabled` | `enabled` is false, not deployed, split/legacy host, or stale discovery | Set `provisioned` and `enabled` to true, deploy, use the canonical single-host URL and refresh. |
| `Invalid deployment config, account selection or stage; see docs/setup.md. Values redacted.` after editing attachments | `enabled: true` without `provisioned: true` | Set both to true. |
| `Attachment storage is already provisioned. Keep attachments.provisioned=true; ...` | `provisioned` removed or set to false after provisioning | Restore `provisioned: true`; use `enabled: false` to switch off. |
| `Attachment guard: cannot prove current Worker settings; deployment stopped.` | Token, permission or network failure while reading the Worker | Check the token's Workers Scripts and Zone Read grants and connectivity, then rerun `sst diff`. |
| Uploader `registration_rejected: server config lacks supervisor-uploader client` | Uploader client missing from `mcpClients` | Add the `supervisor-uploader` entry above and deploy. |
| Setup stops on R2 (HTTP 403, R2 not enabled, `success:false`) | R2 inactive or token lacks R2 Storage Write | Follow the [R2 troubleshooting](setup.md#setup-troubleshooting). |

Do not broaden token scope to bypass a failure. Command logs are private:
`<project>/.local/setup/<stage>/`.

### 9. Record the verification

Keep a private, redacted record of each install:

```text
Supervisor version: vX.Y.Z (release-manifest.json commit: <commit>)
Release asset: https://github.com/example-owner/supervisor/releases/download/vX.Y.Z/supervisor-X.Y.Z.tgz
Hostname: <redacted>        Stage: production        Attachments: off|on
Steps: 1-6 [and 7], with any diagnostics row used
Results: dashboard loaded; list_records {"limit":1} returned an authorized result;
  [attachment tools listed; upload receipt ready; list_task_files listed the file; preview opened]
```

Never include tokens, cookies, authorization codes, private emails or record content.

## One-command self-hosted setup

Install Node 22 or newer and **Bun 1.4.3**, with `bun` and `bunx` on PATH.
Bun is required even when starting the installer with npx: the source workspace
uses `bun.lock` and a frozen Bun install. There is no npm deployment fallback.
Setup checks the running Node version against `package.json` `engines.node`, Bun
against its `packageManager` pin, and that `bunx` resolves before prompting or API
calls. To check manually (compare with the installed release's `package.json`):

```sh
node --version
bun --version
bunx --version
```

Before starting, you must already have:

- A Cloudflare account with Workers, SQLite Durable Objects and R2 enabled.
- An active DNS zone delegated to Cloudflare in that account and an unused
  hostname strictly below that zone.
- An enrolled Zero Trust organization with its `.cloudflareaccess.com` team
  domain and an existing, tested identity provider (email one-time PIN is enough).
- A scoped API token with the [permissions below](#minimal-deployment-token).
  In particular, DNS Read is required for hostname conflict checks.

Setup verifies the domain, account workers.dev registration, Zero Trust and R2 before `bun install` or any SST
command, including `sst state export` during recovery. These checks are read-only;
an empty R2 bucket list is valid. Setup then creates a local source project plus private
configuration. After you review the plan and explicitly confirm deployment, SST
creates the Worker, SQLite Durable Object, Access apps/policies, Managed OAuth
configuration and Worker custom domain. SST bootstraps its state bucket in R2.
Setup does not create accounts, zones, Zero Trust organizations or IdPs, or activate R2.

Use the versioned **release asset**, substituting its owner, repository and version
in the URL. The package's build-time `release-manifest.json` supplies repository,
tag, version and commit; setup never asks for an owner or repository.
These commands run the same dependency-free Node ESM entrypoint:

```sh
npx --yes --package 'https://github.com/example-owner/supervisor/releases/download/vX.Y.Z/supervisor-X.Y.Z.tgz' -- supervisor setup
# Or:
bunx --package 'https://github.com/example-owner/supervisor/releases/download/vX.Y.Z/supervisor-X.Y.Z.tgz' supervisor setup
```

Supply the hostname and the admin's actual IdP login email when prompted. Supply
`CLOUDFLARE_API_TOKEN` using your secret manager/process environment, or enter it
at the hidden terminal prompt. Never put it in command arguments or config files.
The token is kept in process memory, used in authenticated prerequisite reads,
and passed to SST only through its environment; child output is redacted.
The CLI exposes no token argument or API-base override.

Preflight verifies the token, walks hostname suffixes from longest to shortest,
selects an active parent zone and its account, rejects occupied DNS names, reads
the account's registered workers.dev subdomain with
`GET /accounts/{account_id}/workers/subdomain`, reads the existing Zero Trust team
domain, verifies R2 with
`GET /accounts/{account_id}/r2/buckets` (List Buckets), and selects an existing IdP. Matches across
multiple accounts require `--account <id>`; multiple IdPs require `--idp <id>`
or an interactive numbered choice. HTTP/permission failures stop the setup.
The API cannot prove that an IdP login works or that a token grants every later
SST write, so test your login first and review failures without broadening scope
indiscriminately.

Default project directory: `./supervisor-<hostname>`; override with `--dir`.
Default app/stage: `supervisor` / `production`; `--stage` selects another stage
on the first run. Setup runs `bun install --frozen-lockfile`, validates the
[config schema](#deployment-configuration-offline-checked-implementation), prepares
the pinned SST SDK via typecheck, builds assets, and **always shows
`sst diff --stage <stage>` before deploy**.

The Cloudflare API preflight uses read-only requests. Running the SST plan can
initialize its Cloudflare state backend, including creating the `sst-state` R2
bucket when missing. A plan-only run leaves the local project and does not apply
the application plan. In an interactive run, review the displayed operations,
then type `deploy` to apply them.
[Cloudflare home in SST 4.17.1](https://github.com/anomalyco/sst/blob/v4.17.1/pkg/project/provider/cloudflare.go)

For non-interactive deployment, supply all inputs and explicit consent through
flags.

```sh
# CLOUDFLARE_API_TOKEN is already in the private process environment.
npx --yes --package 'https://github.com/example-owner/supervisor/releases/download/vX.Y.Z/supervisor-X.Y.Z.tgz' -- supervisor setup \
  --hostname supervisor.example.com --email admin@example.invalid \
  --dir ./supervisor-project --yes-plan-reviewed
```

`--yes-plan-reviewed` is explicit deployment authorization; omit it for a plan-only
non-interactive run. A failed diff always prevents deployment. For the first
deployment, setup checks
`sst diff --stage <stage> --json` and requires a nonempty plan containing only
Created (`create`) operations on a clean stage. Updates, deletes, imports,
replacements, empty or unreadable plans stop before deployment, even with consent.
The final output
provides the dashboard and `/mcp` URLs plus the ChatGPT connector/OAuth steps.
The generated ChatGPT entry enables `connectorCallbackPattern` by default.

The project keeps the exact release source, its provenance manifest,
`deploy.config.json` in the documented `SUPERVISOR_CONFIG` shape, and a private
`.supervisor-project.json` receipt containing account selection, config digest
and DNS IDs/content observed after successful deployment. It never saves the API
token. Config and receipt use mode 0600; keep these and `.sst` state private and
backed up. `updateCheck.repository` comes from the release manifest.

Rerun the same release command with `--dir ./supervisor-project` (or run from
that directory). It reuses source, hostname, admin, account, zone, IdP and stage
without overwriting them. A matching local receipt allows the same deployment's
exact DNS records on a re-run; setup also rechecks SST state and live domain
ownership before planning. Changed/replaced records fail closed. If deployment
succeeds but DNS readback or receipt saving fails, keep the same project and rerun
with `--dir`. When its receipt has no records, setup reads the existing SST
app/stage state using `sst state export --stage <stage>` and the live Worker
Custom Domain by its state ID. It requires exactly one expected Worker script
and domain in that app/stage, matching account, zone, hostname, service and
production environment, plus the single proxied AAAA `100::` record generated
for that domain. Pending operations, missing state, changed routing, additional
DNS records or any ambiguity stop with the manual procedure below. The receipt
is rebuilt atomically before planning another deployment. The same ownership
check protects the initial post-deploy receipt. No DNS writes, markers, comments,
tags, imports or ownership guesses are used.
Changed private config requires deliberate manual operation; restore the matching
receipt/config for automated re-runs. A new installer version never silently
upgrades an existing source project: follow [manual upgrades](releases.md#upgrade).

A development checkout without a manifest requires explicit
`node bin/supervisor.mjs setup --repository example-owner/supervisor --tag v0.1.0`.
Git-root package installs are not a supported distribution path.

### Setup troubleshooting

`Node: found ...; required ...`, `Bun: found ...; required ...`, or
`bunx: found missing/unusable` stop before setup work. Install/upgrade Node from
[nodejs.org](https://nodejs.org/en/download/) and the pinned Bun version from
[Bun's installation guide](https://bun.sh/docs/installation); ensure Bun's bin
directory is on PATH. Run the manual checks above in the same terminal.

`Workers subdomain is not registered` stops before install or any SST command.
Open **Workers & Pages** in the selected account's Cloudflare dashboard and
register its workers.dev subdomain, then retry. See
[workers.dev registration](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
An authentication/permission or network failure is reported separately. The
[subdomain GET API](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get/)
accepts **Workers Scripts Read** or **Workers Scripts Write (Edit)**; the minimal
deployment token below already includes Write, so no new permission is needed.

`Setup failed [phase]` includes the failed command (or read-only API GET), a
redacted cause and `Log:` path. Fix that cause and rerun with the same `--dir`.
Command logs live under `<project>/.local/setup/<stage>/`, with unique filenames
and mode 0600. They retain non-captured stdout and stderr with secret values
redacted and each stream labeled; complete lines remain readable in the terminal.
Captured stdout, including SST state JSON, stays in memory only and is never
logged or streamed. API/validation failures get a summary log in the same location, including before project initialization. Logs
from earlier attempts are retained. Keep logs private because tool output can
contain sensitive deployment data beyond known environment and argument secrets.

To retry with a token entered interactively, run the same release command in a
terminal and use the same `--dir`. If the process environment already supplies
`CLOUDFLARE_API_TOKEN`, unset that variable in the retry shell first so the
installer shows its hidden prompt. Paste a scoped Cloudflare API token at that
prompt and press Enter. The terminal does not echo the token. Keep it out of
the command line, config files, and shared diagnostic logs.
[Deployment token permissions](#minimal-deployment-token)

Missing domain, Zero Trust or R2 prerequisites stop setup before install and all
SST commands, including recovery state export. For a missing domain, activate its
parent Cloudflare zone in the selected account and use an unused subdomain. For
Zero Trust failures, enroll the organization and check the token's Access:
Organizations Read and Access: Identity Providers Read grants.

For an R2 check failure (including HTTP 403, R2 not enabled, or `success:false`),
check that R2 is activated in the selected Cloudflare account and that the token
has **Workers R2 Storage Write (Edit)** permission scoped to that account. Activate
R2 manually in Cloudflare if needed, correct the token scope, then rerun the same
command (with `--dir` for an existing project). Setup never activates R2 or creates
buckets during preflight; an empty bucket list needs no action. SST bootstraps its
state bucket only after preflight passes.

### Distinguish wildcard DNS from an occupied hostname

A DNS answer for a proposed hostname can come from a wildcard such as
`*.example.com`. Compare the hostname with an unused sibling at the same
depth, then check the selected Cloudflare zone for a record with the **exact
name** and the selected account for a Worker Custom Domain with the **exact
hostname and zone**. Similar DNS answers are a clue. The Cloudflare records and
domain bindings are the ownership evidence. An exact record or existing
binding must be resolved before claiming the hostname. Keep existing wildcard
records and routing when they are serving other names.

Use the Cloudflare dashboard or read-only APIs. The DNS records API accepts
`name.exact`. For Worker Custom Domains, inspect the returned hostname, zone
and service in the selected account. An absent DNS record alone does not prove
that the hostname is available.
[Wildcard DNS records](https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/) ·
[DNS records API](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/) ·
[Worker domains API](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/list/)

### Resume after Access setup and before domain attachment

If deployment stops after creating the Access resources and before attaching the
Worker Custom Domain, keep the original project directory, stage, private config
and receipt. Fix the reported cause and run the same release command with that
`--dir`. The installer reuses the recorded stage. Omit
`--yes-plan-reviewed` on the retry so you can examine the fresh plan before
authorizing deployment.

When the existing resources are already recorded in that SST stage and no
conflicting hostname exists, the new plan should show only the remaining create
operations, including the Worker Custom Domain. Review that plan before typing
`deploy`. If the plan reports an unexpected update, deletion or replacement, or
the installer cannot verify ownership, follow the manual recovery procedure.
An incomplete deployment does not require a new stage, an import or deleting
the existing Access resources.

## Manual recovery after a partial deploy

Use this only for a deployment you have independently verified as your own.
An ownership error leaves DNS untouched and does not authorize adoption.

1. Keep and privately back up the original project, `deploy.config.json`,
   `.supervisor-project.json` and `.sst`. Check account, app, stage and zone against
   your deployment records. Restore the matching receipt/config if damaged;
   do not create a new empty project or edit record IDs to bypass preflight.
2. In that original project, with the same scoped token in the process environment,
   export `bunx --no-install sst state export --stage <stage>` into a private file
   (use `umask 077`). Verify the `SupervisorScript` and `DashboardDomain` resources
   belong to the exact app/stage and account. Compare the domain's hostname, zone,
   service, environment and resource ID with Cloudflare's Worker Custom Domain
   readback (`GET /accounts/<account>/workers/domains/<domain-id>`). Inspect the
   exact hostname using `GET /zones/<zone>/dns_records?name=<hostname>` too.
3. If the same deployment's remote state is intact, restore the original local
   source/config/state access and rerun setup with `--dir`; automatic recovery
   rebuilds the receipt once the two sources agree. Resolve read permission or
   local disk failures and retry without broadening token scope blindly.
4. If state is missing, operations are pending, routing differs or the DNS set is
   unexpected, stop automated setup. Have the account owner reconcile the verified
   original stack using SST's manual recovery tools, then review a manual
   `sst diff --stage <stage>` before any explicitly authorized repair/deploy.
   Keep that installation on the manual upgrade path if proof remains ambiguous.
   Never delete, overwrite or import DNS records that cannot be proven yours.

The installer does not rewrite state to manufacture ownership evidence. The
[pinned SST state exporter](https://github.com/anomalyco/sst/blob/v4.17.1/cmd/sst/state.go)
and [JSON plan format](https://github.com/anomalyco/sst/blob/v4.17.1/cmd/sst/diff.go)
provide the state and operation metadata; the
[Custom Domain read](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/get/)
independently confirms live routing. No extra token write permissions are needed.

## Local development (advanced)

Use Bun 1.4.3 and Node 22 or newer. From the repository root:

```sh
bun install --frozen-lockfile
bun run dev
```

Local development binds loopback, generates fresh synthetic signing keys at
startup and stores SQLite state under `.local/dev`. It requires no cloud account,
credentials, environment file or external identity. Never use this test entrypoint
for deployment. Restarting local development keeps its records; remove only that
local state directory to reset it. Build and default startup never seed data.
Explicit `bun run dev -- --sample` validates `examples/sample-records.json` with
the MCP write schema and seeds local records through authenticated MCP writes.
Existing IDs retain their revisions; stale sample writes must not overwrite them.

Run `bun run test`, `bun run typecheck`, `bun run build`, `bun run bundle:check`
and `bun run dev -- --smoke`. Install the local E2E browser with
`bunx --no-install playwright install chromium`, then run `bun run test:e2e`.
`bun run clean:proof -- <scratch-parent>` exports tracked shared source into a
credential-free directory, with a fresh home and no private files or Git history,
and records every verification exit code. It preserves an externally supplied
`BUN_INSTALL_CACHE_DIR` unchanged. Browser installation needs network access.

## Required deployed runtime inputs

The clean-account graph supplies the following bindings. There are no owner,
host, audience, principal or account defaults:

| Binding | Required value and validation |
| --- | --- |
| `STORE` | New SQLite Durable Object namespace exporting `SupervisorStore`, with its SQLite migration. Each namespace uses the stable singleton key `supervisor-store-v1`. It starts empty. No existing namespace is imported or migrated. |
| `ACCESS_TEAM_DOMAIN` | Trusted team hostname ending in `.cloudflareaccess.com`, without scheme/path. Issuer is `https://` plus this hostname; JWKS is the issuer's `/cdn-cgi/access/certs`. |
| `ACCESS_AUDS` | JSON object mapping exact hostnames to route-class objects: `{ "supervisor.example.com": { "dashboard": ["dashboard-aud"], "mcp": ["mcp-aud"] } }`. Only the exact `/mcp` path selects `mcp`; every other path selects `dashboard`. A missing host/class, malformed list or foreign AUD fails closed; forwarded host headers are ignored. Legacy MCP hosts contain only `mcp`. Split mode explicitly assigns each host's AUD to both classes to preserve its historical host-wide acceptance. Old `{host: [aud]}` bindings are no longer accepted; deploy the generated binding with the Worker. |
| `ALLOWED_EMAILS` | Private JSON object mapping lowercase, validated human email addresses to arrays containing `supervisor:read` and/or `supervisor:write`. Read and write capabilities are independent. Unknown principals are denied, and JWT scope claims do not grant capabilities. Match the edge Access policy to these configured humans. |

Keep principal configuration and credentials out of tracked files, assets and
logs. There are no built-in agents, account identifiers, service-token import
credentials, private repository links or automatic legacy people mappings.
No repository link is displayed. Metadata defaults to Supervisor and UTC;
the optional `DISPLAY_TIMEZONE` binding selects an Intl timezone (for example
`Europe/Prague`). Invalid or absent values fall back to UTC. Stored timestamps
remain UTC.

Cloudflare Access must protect every path on each hostname. The Worker validates
RS256 signatures, issuer, audience for the host and route class, expiration and issued-at claims;
human sessions require a nonempty subject and validated email. Service assertions
are rejected as human viewers. Configure the trusted edge to supply
`Cf-Access-Jwt-Assertion`; browser email headers, query parameters, local storage
and unsigned JWT payloads cannot select a viewer. Tests generate signing keys at
runtime; the production bundle excludes test/local assertion injection.

The footer's **Sign out** link opens `/cdn-cgi/access/logout` on the current
origin, ending the dashboard's Access session; the next visit requires Access
authentication. Cloudflare can also revoke sessions across other Access apps;
this does not sign out of the identity provider. To verify on a deployed,
Access-protected instance, sign in, activate the footer link, then reopen the
dashboard and confirm that Access authentication is required (an active identity
provider session may authenticate automatically). Local tests verify navigation
only, not real session revocation. See [Cloudflare session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/).

## Interface language

The EN / CZ control uses locale codes `en` and `cs`. A valid saved
`localStorage['supervisor.locale']` wins over the server-negotiated request
`Accept-Language`, then English is the default. The server recognizes `en`/`cs`
and their subtags, ranks positive quality weights, and breaks ties by header
order. Unsupported languages, wildcards and malformed/zero weights do not win.
The authenticated private/no-store shell embeds only the supported resolved code;
the original header is never returned. Static/file shells without that bootstrap
use the first supported `navigator.languages` entry, then English.

Switching updates text, accessibility labels, dialogs, state filters, generated
labels, Intl dates and `<html lang>` immediately without reloading. Blocked reads
or writes are caught; the selection remains in memory until navigation. Source
record/evidence text, including explicitly stored custom state/kind/action labels,
is retained verbatim. Default state/kind and client-check labels are generated
from shared dictionaries; server projection keys let the browser change their
language without changing records. Language never participates in identity checks.

## Requesting a viewer's attention

Write `requestedFrom` through `upsert_record` with the current `expectedRev`:

```json
{
  "id": "sample:review",
  "expectedRev": 0,
  "patch": {
    "name": "Review example",
    "state": "review",
    "agent": "Sample agent",
    "requestedFrom": [
      { "issuer": "https://team-example.cloudflareaccess.com", "sub": "sample-subject-001" },
      { "email": "reviewer@example.invalid" }
    ]
  }
}
```

Use the actual issuer/subject from the verified identity in private operator
configuration, or a validated email. Subject entries require the exact issuer and
case-sensitive subject, even if an optional email conflicts. Email-only entries
match case-insensitively. Invalid lists are rejected on write; old missing or
invalid lists match nobody. Legacy waiting text can be displayed but never
creates an identity match. Any legacy mapping must be an explicit operator task.
Completed (`done`), paused, deferred and backlog states suppress current requests.
The authenticated private/no-store response computes `waitingOnYou` for each
viewer, and WebSocket invalidations make each viewer refetch that projection.
The projection is never a stored field and never grants write access.

## Deployment configuration (offline-checked implementation)

The resource graph is implemented and checked offline. An isolated test stage's
[anonymous single-host results and pending signed-in checks](single-host.md#discovery-ownership-and-evidence)
are recorded separately; real token permission sufficiency and OAuth client flows
remain unverified. Use an independent account with Workers, SQLite Durable
Objects and R2 enabled, a delegated DNS zone in that account, and an enrolled Zero
Trust team. Zone/team creation and external IdP setup are prerequisites outside
this graph. For an existing split installation, follow the non-destructive
[migration instructions](single-host.md#migration-from-split-mode) using the same
SST state, app, stage and account. Do not use the replacement procedure below.

Copy `examples/deploy.config.example.json` to the ignored `deploy.config.json`
and replace every reserved example value privately. Set `SUPERVISOR_CONFIG` to
that file's path, `CLOUDFLARE_DEFAULT_ACCOUNT_ID` to the selected account's 32-digit
lowercase hex ID, and `CLOUDFLARE_API_TOKEN` through a secret manager or private
process environment. Never commit or print these values. Do not use global API
keys. Account selection is mandatory, so SST does not discover accounts.

| Config field | Rules / default |
| --- | --- |
| `appName`, `stage` | Required lowercase names matching `[a-z][a-z0-9-]{0,19}`. Stage must equal the explicit SST CLI stage. Each app/stage has separate state and Worker namespace. `production` retains resources and enables SST removal protection. |
| `zoneId`, `zoneName` | Required selected zone ID (32 lowercase hex digits) and DNS name. All configured hosts must be strict subdomains of this zone. Account/zone ownership and absence of conflicts require the later account check. |
| `hostname` | Single mode (recommended): one exact lowercase DNS hostname, without scheme, port, path, credentials or wildcard. Dashboard URL is `https://<host>/`; MCP URL is `https://<host>/mcp`. Mutually exclusive with the two split fields. |
| `legacyMcpHostname` | Optional in single mode only; distinct from `hostname` and in the same zone. Keeps the old host-wide Managed OAuth app and custom domain for connected clients. The Worker permits only `/mcp` there. |
| `dashboardHostname`, `mcpHostname` | Split mode: both required and distinct; mutually exclusive with `hostname` and `legacyMcpHostname`. Exact lowercase DNS hostnames. Each Access app covers its entire hostname; the Worker preserves each host's AUD acceptance on every path. |
| `accessTeamDomain` | Required trusted team hostname ending in `.cloudflareaccess.com`; no scheme or path. |
| `principals` | Required nonempty list of `{email, capabilities}`. Emails are validated and lowercased; duplicates are rejected. Capabilities are unique nonempty lists of `supervisor:read` and/or `supervisor:write`. These are independent. Subject-only authorization is not implemented by the current email-based runtime; issuer/subject remains available for attention matching. |
| `policy.requires`, `policy.excludes` | Optional arrays (default empty). Each condition has exactly one selector: `{email:{email}}`, `{ip:{ip}}` (IP or CIDR), `{geo:{countryCode}}` (two uppercase letters), or `{loginMethod:{id}}` (OTP or IdP UUID). Requires are AND, excludes are NOT. All allow policies include exactly the configured principal emails (OR); a separate includes list, Everyone, bypass and service-token rules are rejected. |
| `allowedIdps` | Nonempty unique list of `onetimepin` or UUIDs for IdPs already configured in the selected team. Default `['onetimepin']`. No IdPs are created or copied. |
| `sessionDuration` | Dashboard/MCP Access session, default `24h`, maximum 744h. |
| `oauthSessionDuration` | MCP OAuth grant session, default `336h`, maximum 744h. |
| `oauthAccessTokenLifetime` | Default `15m`, maximum 24h and no longer than the grant session. All durations use positive integer `m` or `h` units. |
| `mcpClients` | Required nonempty unique list of enabled client entries; `callbackUris` may be omitted only for ChatGPT with `connectorCallbackPattern: true`; rules below. Disabled clients are omitted. |
| `allowLocalProbe` | Default false. Explicitly opt in to the exact local-probe exception only while using a matching listener. Never enables broad localhost/loopback permission. |
| `storeKey` | Optional fixed value `supervisor-store-v1`; any other value is rejected. Matches the unchanged runtime singleton within each new namespace. |
| `displayTimezone` | Optional Intl timezone, default `UTC`. |

Unknown fields fail closed. Config/file errors redact supplied values. The schema
is `infra/config.ts`; the example is tested against it. Build, local dev and tests
do not load private config. `scripts/prepare-sst.ts` bootstraps the pinned SDK
with a temporary metadata-only root config and credential-free `sst install`,
then removes that config. This avoids bundling SDK imports before installation;
it never evaluates the deployment graph or initializes cloud state. Normal SST
app evaluation requires valid private config before state bootstrap, and `run()`
always requires it even in the internal SDK metadata compatibility mode.

For a later authorized deployment, export `SUPERVISOR_CONFIG`,
`CLOUDFLARE_DEFAULT_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` privately as described
above, then run from the repository root. `STAGE` must equal the `stage` field in
private config; the root lockfile pins SST 4.17.1 and `--no-install` refuses any
other CLI.

```sh
STAGE='stage-from-private-config'   # replace with config.stage
bun install --frozen-lockfile
bun run test
bun run typecheck            # also prepares the checksum-verified local SST SDK
bun run build                # generates the UI assets the Worker entrypoint imports
bunx --no-install sst version
bunx --no-install sst diff --stage "$STAGE"
bunx --no-install sst deploy --stage "$STAGE"
```

Always run `bun run build` in the same checkout before `sst diff` or
`sst deploy`. A fresh clone has no generated assets, and SST then fails with
`Could not resolve "./generated/assets"`. Review the `sst diff` plan before
deploying: on a new installation it only creates resources.

`sst version` must report 4.17.1 before deploying. Never omit `--stage`; a
mismatching stage fails before state bootstrap. No automated deployment is included.
The UI assets must be generated before SST builds the production Worker entrypoint.
Keep app name, stage and account stable afterwards; changing them creates a
separate installation. The graph does not adopt resources; resolve conflicting
names/hosts before deployment instead of importing or replacing existing ownership.

### Passkeys with One-time PIN

In the Cloudflare dashboard, go to **Zero Trust -> Integrations -> Identity
providers -> Add -> Passkeys**. Follow the
[Cloudflare Passkeys guide](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/passkeys/)
to configure the provider. Supervisor does not create or copy identity providers.

Passkeys must also be enabled on the specific Access applications. Supervisor
does this through the top-level `allowedIdps` field in `deploy.config.json`:
`infra/supervisor.ts` applies the same list to both the dashboard and MCP Access
apps, covering both hostnames in split mode (and the legacy MCP app if present).

Find the Passkeys IdP ID (UUID) in the identity provider's details in the Zero
Trust dashboard, or list providers with the read-only API request
`GET /accounts/{account_id}/access/identity_providers` and use the Passkeys
provider's `id`. Add it to the existing list, keeping `onetimepin` and any other
allowed methods. For example, this fragment belongs at the config's top level:

```json
{
  "allowedIdps": ["onetimepin", "<passkeys-idp-uuid>"]
}
```

Replace `<passkeys-idp-uuid>` with the provider's UUID before deployment.

To enroll, the user selects **Sign in with a passkey** on the Access login
screen, then **Don't have a passkey? Set one up**. Only within that enrollment
flow does Access verify the user's email with a one-time PIN; the user then saves
the passkey and returns to sign in with it. See Cloudflare's
[Enroll a passkey](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/passkeys/#enroll-a-passkey)
section. The separate One-time PIN option remains available as a fallback.

Access policy is evaluated separately regardless of the login method: configured
`principals` and `policy.requires` / `policy.excludes` still apply.

### Destructive replacement (not a split-to-single migration)

The graph never adopts resources, so a deployment onto hostnames that are already
in use conflicts with the existing Worker custom domains and Access applications.
When you deliberately replace your own earlier installation (this discards its
data), first list what it owns on those exact hostnames and remove only that,
in this order: the Worker custom domains, the self-hosted Access applications for
those hostnames, reusable Access policies and service tokens used only by those
applications, and finally the old Worker script together with its Durable Object
namespace. Leave shared resources (zone, other hostnames and their Access
applications, the SST state bucket) untouched. Then run the deploy sequence above.

### After deploying

New custom domains may need time before DNS and TLS answer. In single mode,
"dashboard host" and "MCP host" below refer to the same configured `hostname`.
Recheck these acceptance criteria on your deployment. See the
[observed anonymous single-host results and curl checklist](single-host.md#discovery-ownership-and-evidence)
for isolated-stage evidence; signed-in checks remain pending. Unauthenticated
probes should show:

- `/` on the dashboard host redirects (302) to your Access team login;
- `/api/ws` on the dashboard host also redirects to Access;
- `POST /mcp` on the MCP host without a token returns 401 with a
  `WWW-Authenticate` header that contains a `resource_metadata="<url>"` value;
- fetching that exact `<url>` from the header returns 200 and its `resource`
  field equals `https://<mcp-host>/mcp`, including the `/mcp` path. Follow the
  header value rather than guessing a well-known path. On the isolated single-host
  stage, the root documents `/.well-known/oauth-protected-resource` and
  `/.well-known/cloudflare-access-protected-resource` identified the host root
  `https://<host>`; only their `/mcp`-suffixed variants identified exactly
  `https://<host>/mcp`;
- `/.well-known/oauth-authorization-server` on the MCP host returns 200.

### Connect a client and verify

1. For a new ChatGPT connector, first set `connectorCallbackPattern: true` on
   the `chatgpt` entry in your private deployment config; no exact callback is
   required for a clean setup (see the
   [example below](#exact-mcp-callbacks)) and deploy through your normal reviewed
   process. Cloudflare Managed OAuth does not advertise RFC 9207
   `authorization_response_iss_parameter_supported`, so new ChatGPT connectors
   use a per-connector callback ID that is unknown until creation. The opt-in
   permits registration for any ChatGPT connector callback ID on the primary
   `/mcp` Access app only; it never changes the legacy host's allowlist.
   In ChatGPT, add `https://<host>/mcp` as the connector URL in single mode
   (`https://<mcp-host>/mcp` in split mode). For another MCP client, use the same
   derived URL. The client must be named in
   `mcpClients` (or reconnect an existing connector). The client opens your
   Cloudflare Access team login; sign in through one of `allowedIdps` with a
   configured principal. Access then redirects back to the client's callback
   and the client reports the connector as connected. On a new installation a
   first `list_records` call returns an empty list. If Access answers
   `invalid_request` / `Redirect URI not allowed by application configuration`,
   copy the exact `redirect_uri` parameter from the failed authorization URL,
   add it unchanged (no wildcard) to that client's `callbackUris`, run
   `sst diff` and `sst deploy` again, and retry the sign-in. A client that was
   connected to an earlier installation may keep its previous callback. For
   fresh ChatGPT DCR rejected before an authorization URL is available, enable
   the opt-in above rather than trying to discover the callback ID in advance.
2. Write one record: ask the client to call `upsert_record` with a new `id`
   and `expectedRev: 0`. The response returns the record at rev 1. Repeating
   the same create returns `rev_conflict` and changes nothing.
3. Read it back independently: `get_record` for that `id` returns rev 1,
   `list_records` includes it, and `get_audit` shows the write (revision 0 to 1
   and the changed fields).
4. Live updates: open the dashboard host, sign in with the same identity and
   keep the page open. Write or update a record through the client; the change
   appears without a reload (WebSocket update).

## Resource and state boundary

Single mode uses two independent allow policies and Access applications:

| App | Destination | Managed OAuth | Worker audience |
| --- | --- | --- | --- |
| `DashboardAccess` | Whole `hostname` (`domain`) | Off; browser login | Dashboard class only |
| `McpAccess` (or `McpPathAccess` during migration) | `destinations: [{type: "public", uri: "<host>/mcp"}, {type: "public", uri: "<host>/.well-known/*"}]` | On; exact DCR allowlist and configured grant/token lifetimes | MCP class only |

The provider is pinned to `@pulumi/cloudflare` 6.24.0. Its public destination
uses `uri` for hostname/path, not `hostname`. The whole-host dashboard app keeps
its `domain` argument stable during migration. With `legacyMcpHostname`, the
original `McpAccess`/`McpPolicy` remain host-wide on that host and the new
path-scoped app/policy use `McpPathAccess`/`McpPathPolicy`.

Access owns discovery, registration, authorization and refresh. If a discovery
request reaches the Worker, it returns no OAuth metadata (404 for an authorized
dashboard assertion, 403 for a wrong class); there is no second OAuth server.
Anonymous path-scoped discovery and the exact `/mcp` resource were observed on an
isolated test stage. See the [single-host evidence and pending checks](single-host.md#discovery-ownership-and-evidence)
and provider
[Managed OAuth documentation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).

One `sst.cloudflare.Worker` builds `apps/worker/src/worker.ts`, creates the SQLite
`SupervisorStore` class with migration `v1`, and binds `STORE` locally to that
class, without namespace/script IDs. `ALLOWED_EMAILS` is a `secret_text` binding;
principal policy inputs and the capability map are Pulumi secret outputs. No
records are seeded; new application state starts empty. Samples require explicit
authenticated MCP writes later. No old state, resource lookup or import is used.

Worker `url:false` disables workers.dev via SST. The explicit
`WorkersScriptSubdomain` disables both workers.dev and version previews after the
Worker component (including SST's URL control). Custom domains explicitly enable
hostname routing and disable previews: one in single mode, two with a legacy host
or in split mode. They bind the configured zone/hosts to that Worker after the Access
apps and alternate-URL controls. There are no duplicate SST domain declarations,
DNS record resources, tunnels, KV or D1. Stack outputs include the two URLs and the nonsecret account ID / exact Worker script name for target readback.
Tests use Pulumi provider mocks plus an SST component double; they check our
transform and dependencies without invoking SST's cloud-reading migration/build
helpers. Strict typecheck separately checks actual pinned SST/provider types.

SST Cloudflare home stores infrastructure state in the selected account's R2
`sst-state` bootstrap bucket, partitioned by app/stage; this is separate from DO
application records. The pinned
[SST 4.17.1 home implementation](https://github.com/sst/sst/blob/v4.17.1/pkg/project/provider/cloudflare.go)
lists/creates that bucket and reads/writes/deletes state objects and locks. With
an explicit account ID it skips account-list discovery. SST's pinned Worker
migration helper reads the script list/settings, and its URL helper updates the
script subdomain flag. These calls fit the permissions below. Local `.sst/`,
`.local/`, environment files and private deploy config remain ignored. Treat
remote/local state as private even though sensitive resource inputs are marked
secret; keep state and its encryption material protected and backed up.

## Optional attachment storage

Attachments are opt-in in the private deployment config:

```json
"attachments": { "provisioned": true, "enabled": true }
```

Both values default to false; `enabled: true` requires `provisioned: true`.
Omitting the section preserves the legacy resource graph: no attachment bucket,
public-domain control, binding or extra runtime environment setting. It requires
no new token grants. R2 used by SST's state backend is separate.

Provisioning creates an SST `Attachments` R2 bucket and an
`AttachmentsPublicAccess` managed-domain control with `enabled: false` (r2.dev
is off). No public custom domain, CORS policy or anonymous access is created.
The Worker gets exactly one `r2_bucket` binding named `ATTACHMENTS`. Both the
SST component and underlying bucket use `protect: true, retainOnDelete: true`.
The existing **Workers R2 Storage Write (Edit)** grant now also manages this
application bucket and its disabled r2.dev domain; this broadens use of that
already documented grant, without adding a token permission. Workers Scripts
Write updates the binding; Zone Read and Workers Scripts Read (included in Write)
supply the guard's identity/settings reads. The uploader needs the existing
Access Apps and Policies Write grant only when adding its exact callback to the
canonical MCP app. See [uploader setup](uploader.md). Dashboard OAuth remains off;
legacy MCP callbacks remain unchanged. No other Access change is needed.

After provisioning, keep `provisioned: true`. Toggle only `enabled` to hide/show
attachment routes and tools. OFF retains the bucket, its binding, SQLite links,
migrations and data; ON restores access to the same objects. Graph tests prove
ON/OFF changes only `ATTACHMENTS_ENABLED` in the Worker environment.

Before constructing any application resources, every SST run resolves the most
specific token-visible active parent zone using the same resolver as setup,
checks zone/account identity, checks the configured hostname's Worker custom
domain service, and reads that exact Worker's `/settings`. The script name uses
SST's own pinned naming function, including truncation. Existing `ATTACHMENTS`
R2 bindings reject `provisioned: false`. Authentication, network, malformed
responses and contradictory identities stop deployment. A structured HTTP 404
is accepted as first deployment only after zone/account identity succeeds and
no domain exists. **Unverified:** the exact missing-script Cloudflare error code
(including 10007) and real scoped-token sufficiency require authorized live
readback. No bypass switch is provided.

Protection alone is insufficient: SST 4.17.1 uses Pulumi Up without preview and
can update a dependent Worker before refusing a protected bucket deletion.
`node scripts/attachment-offline-proof.mjs` reproduces that partial update and
then proves the production guard stops it with identical resource state and the
Worker still bound. The fixture uses local dynamic resources, mocked HTTP,
SST local home and a Pulumi file backend, without cloud credentials. It records
SST 4.17.1, Pulumi CLI/platform SDK 3.215.0 and repository SDK 3.277.0, commands,
outputs and state exports under ignored `.local/s6-proof-*` directories.

Recorded offline result (the test rechecks these on every run):

| Command on fixture stage | Exit | Readback |
| --- | --- | --- |
| `sst deploy`, provisioned | 0 | Bucket protected/retained; Worker bound. |
| `sst diff`, omitted bucket, control without guard | 1 | Protected deletion rejected; resources unchanged. |
| `sst deploy`, omitted bucket, control without guard | 1 | Protected deletion rejected **after** Worker updated to `unbound`. |
| `sst deploy`, restored declaration | 0 | Worker bound again. |
| `sst deploy`, omitted bucket, production guard | 1 | Two-step-deprovision error; all resource state identical; Worker still bound. |

Raw SST exports after failed Up are not byte-identical: the deployment manifest
and secrets-provider metadata change. The test compares the complete resources
array and pending operations, and preserves both raw exports for inspection;
no resource input, output, protection or binding changes with the guard.

### Rollback and intentional deprovision

For a runtime rollback set `enabled: false` while keeping `provisioned: true`,
then review `bunx --no-install sst diff --stage <stage>` and deploy the same
stage/config. Expect only a Worker update. Read back the binding, bucket name,
r2.dev disabled state and retained record links before enabling again. To roll
back application code after provisioning, preserve this S6 infrastructure and
guard; do not deploy a pre-S6 resource program that omits the bucket. Before any
provisioning, a rollback to the preceding revision is safe after confirming the
attachment bucket/binding is absent. Configuration flags are not a deprovision
mechanism.

Intentional deprovision requires two separately reviewed infrastructure edits,
with backups of objects, SQLite attachment links and private SST state first:

1. Disable runtime access. Keep `provisioned: true` and the bucket declaration,
   explicitly remove only the `ATTACHMENTS` binding from the Worker transform,
   and change protection to false on both component and bucket child. Keep
   `retainOnDelete: true` and the r2.dev control disabled. Review diff, deploy,
   and verify the binding is absent, bucket remains private and state records
   the bucket as unprotected. Rollback this step by restoring the binding and
   both protection options, then deploy with `provisioned: true`.
2. Only after that readback, explicitly remove the bucket and disabled public
   domain control from the program and remove the attachments config section.
   The guard can now confirm the binding is absent. Review diff and deploy;
   retention detaches the bucket from state rather than deleting objects.
   Verify the Worker has no binding and the retained bucket/data still exist
   privately. Reattachment requires a reviewed import of that exact retained
   bucket into the protected declaration before restoring the binding; do not
   create a replacement bucket or assume setting the flag restores it.

Any later permanent deletion of retained objects/bucket is a separate, explicit
operator action after backup and reference review, never part of ordinary
rollback or a config toggle. Do not drop attachment tables as part of OFF or
infrastructure rollback. **Unverified:** previous stack outputs are not consumed
by the in-program guard, and the independent live reads are not an atomic lock
against concurrent external routing/binding edits. Keep app/stage/account/zone/
host identity fixed during upgrade and avoid concurrent deployments; changing
that identity requires a separately reviewed migration.

## Minimal deployment token

Scope account grants to the **new account only** and zone grants to the
**selected zone only**. The intended minimal set is:

| Scope | Permission | Used by |
| --- | --- | --- |
| Account | Workers Scripts Write (dashboard may say Edit), or Workers product Admin under the newer role model | New Worker creation/upload/read, SQLite DO binding/migration, secret binding, SST script migration reads and subdomain/preview controls. An existing-Worker editor cannot create a new Worker. |
| Account | Access: Apps and Policies Write (Edit) | Policies/apps, Managed OAuth and AUD readback. |
| Account | Access: Organizations Read | Read-only preflight: discover the existing organization's `auth_domain`. |
| Account | Access: Identity Providers Read | Read-only preflight: list existing usable IdPs; existence does not prove login. |
| Account | Workers R2 Storage Write (Edit) | Read-only R2 List Buckets preflight before install and all SST calls (domain and Zero Trust are checked too); later SST home bucket bootstrap, state objects, locks and encryption metadata. |
| Zone | Workers Routes Write (Edit) | Worker custom domain(s). |
| Zone | Zone Read | Selected-zone validation/provider resolution. |
| Zone | DNS Read | Read-only `/zones/<zone>/dns_records` calls for preflight hostname conflicts and deployment/recovery receipt readback. |

This list follows Cloudflare's
[token permission definitions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
and [Workers creation/domain permissions](https://developers.cloudflare.com/workers/authorization/workers/).
The graph creates custom domains without explicit DNS records, so DNS Write is
not requested. No Account Settings Read, D1, KV, Tail, global Zero Trust Write,
User Details, Memberships, token creation or IdP creation grant is needed by the
intended calls. Exact token sufficiency still requires the separate-account
validation; if a pinned tool makes an additional call, record it and scope the
permission before claiming validation. Do not start with a broad Workers template.

## Manual provider and client steps

The advanced manual path consumes private config. Before an authorized deployment:

1. Activate the DNS zone on Cloudflare, including the registrar nameserver change
   if needed.
2. Create/enroll a Zero Trust organization and choose a plan in the dashboard.
   **Unverified:** whether a new Free-plan enrollment asks for a payment method,
   and whether a brand-new organization can be created by API.
3. Configure an IdP (one-time PIN is sufficient) and verify the intended human
   login. The deployment token does not create IdPs or organizations.
4. Create the narrowly scoped deployment API token manually. No token-minting
   bootstrap permission is required.
5. Set the principal's actual IdP login email privately. An account-profile email
   may differ and must not silently replace it.
6. After deployment, log in through a browser; check `/api/data.json` and a live
   `/api/ws` update from the same dashboard session.
7. Add the ChatGPT connector at `https://<host>/mcp` and approve consent. Verify a
   read and a revisioned sample write, then observe its dashboard update.

Installer prerequisite checks are read-only. Zone and organization creation remain
manual. A setup re-run recognizes exact DNS records in the same local project's
receipt, or rebuilds an empty receipt using the strict SST state and Custom Domain
proof above. Existing installations without that project use the manual flow. API
presence of an IdP cannot prove login. Exact permission sufficiency remains
separate-account verification work.

## Exact MCP callbacks

Each enabled entry requires at least one exact callback URI, except `chatgpt`
with `connectorCallbackPattern: true`, where `callbackUris` may be omitted or `[]`.
Any supplied URIs must still be exact; nothing is guessed or auto-discovered. Each
OAuth app exposes one DCR allowlist, so the graph flattens the validated per-client
lists into that exact union by default. This constrains
redirects, not client identity; it does not implement a second OAuth server or
promise a tested client integration. Unknown config client names and duplicate
clients/URIs fail.

| `client` | Allowed exact URI form in `callbackUris` | Optional `connectorCallbackPattern` |
| --- | --- | --- |
| `chatgpt` | `https://chatgpt.com/connector/oauth/<callback-id>` with a nonempty alphanumeric/underscore/hyphen ID, or `https://chatgpt.com/connector_platform_oauth_redirect`. Record the actual URI when available. May be omitted or `[]` only with the opt-in. | Defaults to `false`; `true` adds only `https://chatgpt.com/connector/oauth/*` to the primary MCP app's DCR allowlist. |
| `claude` | `https://claude.ai/api/mcp/auth_callback` or `https://claude.com/api/mcp/auth_callback`. List both; see [Claude connector](#claude-connector). | Not allowed, even if `false`. |
| `codex` | `http://127.0.0.1:<explicit-port>/callback/<id>`, where the ID is derived from this deployment's exact MCP URL; see below. Does not require `allowLocalProbe`. | Not allowed, even if `false`. |
| `local-probe` | Only with `allowLocalProbe:true`: `http://127.0.0.1:<explicit-port>/callback` with a matching running listener. Port changes require an exact config update. | Not allowed, even if `false`. |

### Existing deployment callback updates

After editing private `mcpClients`, use the original existing deployment directory
with its existing app, account, state and private environment selection
(`SUPERVISOR_CONFIG`, `CLOUDFLARE_DEFAULT_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`).
Replace `<stage>` with that deployment's `config.stage`: review
`sst diff --stage <stage>`, then run `sst deploy --stage <stage>` only after the
plan has been reviewed and deployment is authorized. Use the installed pinned CLI:

```sh
bunx --no-install sst diff --stage <stage>
bunx --no-install sst deploy --stage <stage>
```

A plain installer rerun is not the update path: changing private `mcpClients`
changes the config digest, so the installer correctly stops on a mismatch with
its receipt. Live DCR, consent and a successful `list_records` call remain
separate acceptance checks after deployment.

### Hosted ChatGPT plugin

For a new ChatGPT setup, add this entry to `mcpClients` in your private config
before deploying and creating the connector:

```json
{
  "client": "chatgpt",
  "connectorCallbackPattern": true
}
```

Cloudflare Access Managed OAuth does not advertise RFC 9207
`authorization_response_iss_parameter_supported`. New ChatGPT connectors therefore
use `https://chatgpt.com/connector/oauth/<callback-id>`, with an ID unknown before
connector creation; an exact-only allowlist rejects fresh dynamic client
registration (DCR). The opt-in appends exactly the single Cloudflare HTTPS path
pattern above to the primary `/mcp` app (`McpPath` with `legacyMcpHostname`, otherwise
`Mcp`, including split mode). A clean config with only the entry above produces
exactly `["https://chatgpt.com/connector/oauth/*"]` on the primary app.

For migration with `legacyMcpHostname`, retain the existing exact `callbackUris`
on their client entries: legacy keeps exactly that flattened list, while primary
gets the same exact list plus the pattern once. The flattened exact list must be
nonempty when a legacy host is configured; a pattern-only migration config is
rejected. Dashboard OAuth remains disabled. Without the flag, the graph is unchanged.

This permits **any ChatGPT connector** to register a callback ID, rather than only
an individually listed connector. Access policy and configured principals still
gate login. Use the opt-in only when that registration scope is acceptable;
keep it disabled for exact-only registration. It does not add another OAuth
server or change where application data is stored.

For an existing deployment, follow the [manual callback config update path](#existing-deployment-callback-updates)
from its original deployment directory, then create and authorize the hosted
plugin using the exact `https://<host>/mcp` URL, then select that authorized plugin
in the intended chat. Ask ChatGPT to call `list_records` and verify the MCP tool
result in that chat. Authorization alone does not prove the plugin is selected
or that an MCP tool call works. An anonymous 401 or protected resource metadata
(PRM) discovery response is not a read.

All wildcards in `callbackUris` still fail validation, including the literal
opt-in pattern, encoded `%2A`, broader paths and wildcard hosts. Other rejected
callbacks include localhost/IPv6 loopback, credentials, queries, fragments and
unexpected hosts or paths. Local probe callbacks fail by default. Both
`allowAnyOnLocalhost` and `allowAnyOnLoopback` are always false, including when the
exact local listener is enabled. No broader pattern opt-out exists. The provider
declaration currently describes HTTPS URIs; the explicitly opted-in exact HTTP
loopback case is retained from the design and must be confirmed against the actual
service in separate-account validation before claiming local-probe support.

### Claude connector

Claude registers with Cloudflare Access Managed OAuth before it opens a sign-in
page. Access has an exact DCR callback allowlist, built from `mcpClients`, and
setup enables only ChatGPT. Without a `claude` entry no Claude callback is
allowed, and Claude reports `Couldn't register with Supervisor sign-in service`.

Anthropic documents `https://claude.ai/api/mcp/auth_callback` as Claude's
callback, says it may change to `https://claude.com/api/mcp/auth_callback`, and
recommends allowlisting both. Add this entry to `mcpClients` in your private config:

```json
{
  "client": "claude",
  "callbackUris": [
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback"
  ]
}
```

An entry that lists only the `claude.ai` callback rejects a registration that
uses the `claude.com` callback. Deploy the change through the
[callback update path](#existing-deployment-callback-updates). Then add the
connector in Claude with the exact `https://<host>/mcp` URL and leave the
advanced settings empty. The expected result is the Access team login, then
consent, then the [current tools](#register-or-refresh) in the connector.

**Confirmed** on one deployment on 2026-12-17: Claude showed the message above
while `mcpClients` had no `claude` entry and no Access app allowed a Claude
callback. ChatGPT worked on the same deployment. The missing callback was then
added and deployed.

**Not confirmed:** the request that Claude sent, including its `redirect_uri`
and registration mode, was not captured. A signed-in Claude connection after the
callback update still needs a live check.

Claude registration modes with Cloudflare Managed OAuth:

| Mode | Status | Basis |
| --- | --- | --- |
| Dynamic client registration (DCR) | Use this mode. Failed without a Claude callback; success with both callbacks is not confirmed yet | The generated MCP Access app enables DCR for the exact callbacks in `mcpClients`. |
| Client ID metadata document | Do not rely on it. Failed with the same message, but only tried without a Claude callback | The generated Access app has no setting for this mode. It needs `client_id_metadata_document_supported: true` in `/.well-known/oauth-authorization-server`. |
| Client ID entered in advanced settings | Not tested | Supervisor creates no OAuth client for Claude, so setup has no client ID to enter. |

To diagnose a rejected registration without Claude, fetch
`/.well-known/oauth-authorization-server` on the MCP host and send a public
client registration with one callback to its `registration_endpoint`:

```sh
REGISTRATION_ENDPOINT='<registration_endpoint from the metadata>'
curl -q --max-time 15 -sS -i -X POST "$REGISTRATION_ENDPOINT" \
  -H 'Content-Type: application/json' \
  -d '{"client_name":"callback-check","redirect_uris":["https://claude.com/api/mcp/auth_callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}'
```

A 2xx response means that Access accepts the callback, and it registers an unused
client. A 4xx response means that Access rejected the registration: read its
`error` value and compare the callback with the deployed `mcpClients`. Record
only the status and the `error` value in shared notes, never the returned
`client_id`, hostnames or account IDs. Repeat the check with the `claude.ai`
callback.

### Native Codex

The native callback format was verified with codex-cli 0.162.1 on 2026-11-28
against a local OAuth discovery and DCR fixture, without Cloudflare. Cloudflare
Access acceptance of the exact HTTP loopback URI at DCR and `/authorize` remains
**unverified**, pending a separately authorized live test.

Set a fixed callback port in `~/.codex/config.toml` and register the server:

```toml
mcp_oauth_callback_port = 45172

[mcp_servers.supervisor]
url = "https://supervisor.example.com/mcp"
```

Replace the example host with your deployment's MCP host: `mcpHostname` in split
mode or `hostname` in single-host mode. Keep the URL exact, with no trailing
slash. Without `mcp_oauth_callback_port`, Codex chooses a random port on each
login, which cannot work with an exact allowlist.

Print the callback locally from that same MCP URL (optional second argument:
port; default `45172`):

```sh
node scripts/codex-callback.mjs https://supervisor.example.com/mcp
```

For this example, the output is
`http://127.0.0.1:45172/callback/XJvBgQB95V1n`. Add it as a `codex` entry in
`mcpClients` in your private deployment config, preserving other clients:

```json
{
  "client": "codex",
  "callbackUris": ["http://127.0.0.1:45172/callback/XJvBgQB95V1n"]
}
```

Codex uses `CallbackSpecific` when discovery does not advertise
`authorization_response_iss_parameter_supported`, as with Access Managed OAuth.
The 12-character ID is base64url without padding of the first 9 bytes of SHA-256
over the complete WHATWG-serialized MCP server URL, with its fragment removed.
The server name in `[mcp_servers.supervisor]` does not affect it; changing the
host or adding a trailing slash does. The helper and config validation share
this calculation. Validation accepts only the deployment's canonical `/mcp`
URL ID, with an exact HTTP `127.0.0.1` callback, explicit port and no extra path,
credentials, query, fragment, encoding variants or wildcards.

In single+legacy mode, both the primary and legacy host's `/mcp` IDs are accepted:
`infra/supervisor.ts` routes the legacy host through host-wide `McpAccess`, and
the primary `/mcp` through `McpPathAccess`. Both receive the same exact callback
union. Split and fresh single-host modes use `McpAccess`; Dashboard OAuth stays
disabled in every mode. No pattern flag or `allowLocalProbe` opt-in is needed,
and `allowAnyOnLocalhost` and `allowAnyOnLoopback` remain false.

For an existing deployment, follow the [manual callback config update path](#existing-deployment-callback-updates)
from its original deployment directory, then run:

```sh
codex mcp login supervisor
```

Complete login/consent, then ask Codex to call the `supervisor` server's
`list_records` tool and verify the returned MCP tool result. An anonymous 401 or
PRM discovery response is not a read; login success alone is not a tool-call
verification. Record sanitized DCR and `/authorize` acceptance separately before
claiming Cloudflare compatibility.

Before advertising a client, inspect its actual `redirect_uri` and sanitized
Access readback, complete login/consent, authorization code/PKCE as applicable,
refresh/reconnect and MCP read/write. Record client/version/date and exact
nonsecret callback. Negatively test wrong paths, hosts, ports and unlisted
redirects; wrong issuer/AUD/expired assertions; and no exposed alternate URL.
Use sample data only: independently read back a revisioned write, `check_record`
and audit attribution, then observe desktop/mobile WS updates without reload.
Keep token/code/cookie values out of evidence. Provider readback and observed
browser updates are separate proof. These checks remain for the authorized
independent-account slice.

Optional remote probes require an explicit HTTPS sample-account URL via their
first argument or `SAMPLE_ACCOUNT_URL`; `scripts/e2e-authorized.mjs` additionally
requires the interactively obtained opaque token in `SUPERVISOR_ACCESS_TOKEN`.
These probes can write synthetic records or register a test OAuth client. Run
them only against an explicitly authorized separate sample account, never as part
of offline tests. Do not print or commit tokens. No remote probe is required for
local development or the clean-export proof.

### Agent skill

The [Supervisor skill](../skills/supervisor/SKILL.md) ships in the release
package and the clean export as the `skills/supervisor` directory. Install the
whole directory, not only `SKILL.md`, into the agent's skills directory, for
example `$CODEX_HOME/skills/supervisor` for Codex. The skill links its
[side-chat workflow](../skills/supervisor/side-chat.md) by a relative path, so
side chats that handle a single dashboard record find it in a clean profile.
The [follow-up workflow](../skills/supervisor/follow-up.md) for expired plans and
unconfirmed handoffs ships the same way, as does the
[escalation workflow](../skills/supervisor/escalation.md) for overdue next actions.
Repository docs such as the MCP contract are referenced by release-tag URLs, so
the installed skill needs no files outside its directory.
Invoke the skill explicitly in a side chat to allow it to rename that side chat.

## Release source

To enable update notices, merge `{"updateCheck":{"repository":"example-owner/supervisor"}}`
into your private deployment config, using the repository you installed from.
The value must match `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$` exactly. Without it, the
Worker makes no release requests and shows no notice; `updateCheck.enabled: false`
also disables checks. `supervisor setup` fills the
repository from the installed release. See [release configuration and privacy](releases.md#update-check-and-privacy)
for the derived URLs and optional HTTPS metadata URL override.

## Dedicated OAuth uploader

For the public-client login, local token cache, upload receipts and local-only logout,
see [OAuth uploader CLI](uploader.md). Live OAuth qualification remains pending S6;
attachments remain disabled by default.
