# Local setup and runtime configuration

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
are recorded separately; minimal token permissions and real OAuth client flows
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
do not load private config. Only `scripts/prepare-sst.ts` sets the internal
`SUPERVISOR_SDK_INSTALL=1` metadata mode while running credential-free `sst install`;
it is not a deployment option. Normal SST app evaluation requires valid config
before state bootstrap, and `run()` always requires it even in SDK mode.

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
DNS record resources, tunnels, KV or D1. The only stack outputs are the two URLs.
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

## Minimal deployment token

Scope account grants to the **new account only** and zone grants to the
**selected zone only**. The intended minimal set is:

| Scope | Permission | Used by |
| --- | --- | --- |
| Account | Workers Scripts Write (dashboard may say Edit), or Workers product Admin under the newer role model | New Worker creation/upload/read, SQLite DO binding/migration, secret binding, SST script migration reads and subdomain/preview controls. An existing-Worker editor cannot create a new Worker. |
| Account | Access: Apps and Policies Write (Edit) | Policies/apps, Managed OAuth and AUD readback. |
| Account | Access: Organizations Read | Proposed read-only preflight: discover the existing organization's `auth_domain`. |
| Account | Access: Identity Providers Read | Proposed read-only preflight: list existing usable IdPs; existence does not prove login. |
| Account | Workers R2 Storage Write (Edit) | SST home bucket bootstrap, state objects, locks and encryption metadata. |
| Zone | Workers Routes Write (Edit) | Worker custom domain(s). |
| Zone | Zone Read | Selected-zone validation/provider resolution. |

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

The current graph consumes private config; an interactive installer and its
read-only preflight are a proposal, not implemented automation. Before a later
authorized deployment:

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

Proposed preflight checks are read-only: exact active zone, free hostname, existing
organization/team domain, usable IdP, token permission scope and SST home. They
must fail before writes on missing prerequisites. A migration must instead
recognize the existing resources owned by the same stack; a generic "hostname
free" check is inappropriate there. API presence of an IdP cannot prove login.
These checks and exact permission sufficiency remain separate-account work.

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
| `claude` | `https://claude.ai/api/mcp/auth_callback`. | Not allowed, even if `false`. |
| `local-probe` | Only with `allowLocalProbe:true`: `http://127.0.0.1:<explicit-port>/callback` with a matching running listener. Port changes require an exact config update. | Not allowed, even if `false`. |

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

All wildcards in `callbackUris` still fail validation, including the literal
opt-in pattern, encoded `%2A`, broader paths and wildcard hosts. Other rejected
callbacks include localhost/IPv6 loopback, credentials, queries, fragments and
unexpected hosts or paths. Local probe callbacks fail by default. Both
`allowAnyOnLocalhost` and `allowAnyOnLoopback` are always false, including when the
exact local listener is enabled. No broader pattern opt-out exists. The provider
declaration currently describes HTTPS URIs; the explicitly opted-in exact HTTP
loopback case is retained from the design and must be confirmed against the actual
service in separate-account validation before claiming local-probe support.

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

## Release source

To enable update notices, merge `{"updateCheck":{"repository":"example-owner/supervisor"}}`
into your private deployment config, using the repository you installed from.
The value must match `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$` exactly. Without it, the
Worker makes no release requests and shows no notice; `updateCheck.enabled: false`
also disables checks. The planned `supervisor setup` (issue #8) will fill the
repository from the installed release. See [release configuration and privacy](releases.md#update-check-and-privacy)
for the derived URLs and optional HTTPS metadata URL override.
