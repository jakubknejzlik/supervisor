# Single-host deployment: design and remaining verification

The resource graph, route-class assertion checks and local tests are implemented.
A real isolated test stage of this exact single-host graph was deployed and
probed anonymously, with provider configuration read back. The observations below
record that stage's path-scoped discovery behavior. Signed-in browser and real
client OAuth flows remain pending; anonymous results do not verify those flows.

## Target shape

Supply one `hostname`, for example `supervisor.example.com`, in private config.
The graph derives the dashboard and MCP URLs:

| Path | Handler | Access app | Accepted Worker AUD |
| --- | --- | --- | --- |
| `/`, `/api/data.json`, `/api/ws`, assets | Worker | Whole-host dashboard, Managed OAuth off | Dashboard only |
| Exact `/mcp` | Worker | Path-scoped MCP, Managed OAuth on | MCP only |
| `/.well-known/*` | Access edge (discovery paths observed below) | MCP public destination | Worker never emits OAuth metadata |

There is one Worker, one custom domain, the same SQLite Durable Object namespace
and stable `supervisor-store-v1` singleton, and the unchanged `/api/ws` route.
Two independent applications and audiences remain. No provider, storage system,
OAuth implementation or data flow is added. Access handles OAuth and human login;
the Worker checks signed assertions and application capabilities, and the Durable
Object stores records and audit history. SST state remains in R2.

`ACCESS_AUDS` is generated as:

```json
{
  "supervisor.example.com": {
    "dashboard": ["dashboard-aud"],
    "mcp": ["mcp-aud"]
  },
  "legacy-mcp.example.com": {
    "mcp": ["legacy-mcp-aud"]
  }
}
```

The legacy entry exists only when configured. Unknown hosts and missing route
classes fail closed with 403 for supplied assertions; missing assertions return
401. Dashboard assertions fail on `/mcp`; MCP assertions fail on dashboard,
API, WebSocket and asset paths. Only exact `/mcp` selects MCP, so `/mcp/` is not
an alternate MCP endpoint. Identity allowlisting and capabilities still apply.
Old array-per-host bindings are removed. Split mode uses the same new format,
assigning each host's original AUD to **both** classes: historically every path
on either split host accepted that host's AUD, and that behavior is preserved.

## Discovery ownership and evidence

The pinned provider's `destinations` field accepts public entries with `uri`.
The MCP app has both `<host>/mcp` and `<host>/.well-known/*`. The dashboard app
keeps a host-wide `domain`, with Managed OAuth disabled. Anonymous probes observed
the more-specific Access match serving discovery through the MCP application.
A path-only `/mcp` destination would leave root discovery under the dashboard app.
The Worker never supplies substitute metadata: authenticated discovery requests
that reach it return 404 or 403, with no OAuth endpoints or challenge header.

### A) Anonymous (no cookie, no token) — observed

These results came from the isolated test stage, not the earlier host-wide
Managed OAuth assessment. Hostnames and audience values are placeholders.

| Probe or readback | Observed result |
| --- | --- |
| `/`, `/api/state`, `/api/ws`; `/api/ws` also with WebSocket upgrade headers | 302 to Access login. The login URL's `kid` is the dashboard application's AUD. Response header: `WWW-Authenticate: Cloudflare-Access resource_metadata="https://<host>/.well-known/cloudflare-access-protected-resource/<path>"`, scoped to the requested path. |
| Exact `/mcp` | 401 from the MCP Access application, with `WWW-Authenticate: Bearer realm="OAuth", error="invalid_token", ... resource_metadata="https://<host>/.well-known/cloudflare-access-protected-resource/mcp"`. No redirect to browser login. |
| `/mcp/x` (any subpath) | 401 from the same MCP Access application, no redirect. The `resource_metadata` suffix follows the requested path (`.../cloudflare-access-protected-resource/mcp/x`); MCP clients must use the challenge from exact `/mcp`. |
| Root metadata: `/.well-known/oauth-protected-resource` and `/.well-known/cloudflare-access-protected-resource` (no suffix) | 200 from Access. `resource` is the host root `https://<host>`, not the MCP endpoint. Do not use these documents for the MCP client. |
| Scoped metadata: `/.well-known/oauth-protected-resource/mcp` and `/.well-known/cloudflare-access-protected-resource/mcp` | 200 from Access. `resource` is exactly `https://<host>/mcp`; `authorization_servers` is an array containing only the configured Access team domain. The 401 challenge on `/mcp` advertises the `cloudflare-access-protected-resource/mcp` document. |
| `/.well-known/oauth-authorization-server` | 200 from Access. |
| Provider readback: Access applications | Two independent applications with distinct AUDs. Dashboard: `domain=<host>`, Managed OAuth disabled. MCP: destinations `<host>/mcp` and `<host>/.well-known/*`, Managed OAuth enabled. |
| Provider readback: MCP DCR | `allowed_uris` contains only the configured callbacks; localhost and loopback are both false. This is configuration evidence, not a completed client registration. |
| Provider readback: dashboard DCR | Provider defaults keep localhost and loopback true. These settings are inert while dashboard Managed OAuth is disabled. |
| Worker binding readback | `ACCESS_AUDS = {"<host>": {"dashboard": ["<dashboard AUD>"], "mcp": ["<mcp AUD>"]}}`. |

Access matching `/mcp/x` to the MCP application does not make it a Worker MCP
endpoint: only exact `/mcp` selects the Worker's MCP route class.

### B) Signed in — pending (not yet verified)

| Check | Status |
| --- | --- |
| Browser Access login and live WebSocket updates | **Pending** |
| Real ChatGPT OAuth: DCR using the exact callback and token `resource` | **Pending** |
| Authenticated MCP read/write | **Pending** |
| Cross-audience token rejection using real assertions in both directions | **Pending**; currently covered by unit tests only. |

**Unverified:** the two apps share the `CF_Authorization` cookie name. Visiting
`/mcp` in a browser may replace the dashboard cookie and require login again.
Route-specific audience validation prevents token crossover even if that occurs.

### Verify your deployment

- [ ] Replace the example host below with your deployment host. Run without
  cookies or tokens; do not follow redirects. `-q` ignores local curl config.
  Compare statuses, `Location` (including `kid`) and `WWW-Authenticate` with A.

  ```sh
  DEPLOY_HOST='supervisor.example.com'
  for path in / /api/state /api/ws /mcp /mcp/x; do
    curl -q --http1.1 --max-time 15 -sS -D - -o /dev/null \
      -H 'Cookie:' -H 'Authorization:' "https://$DEPLOY_HOST$path"
  done
  curl -q --http1.1 --max-time 15 -sS -D - -o /dev/null \
    -H 'Cookie:' -H 'Authorization:' -H 'Connection: Upgrade' \
    -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" "https://$DEPLOY_HOST/api/ws"
  ```

- [ ] Inspect discovery status and JSON. Root and scoped metadata differ: the
  documents without a suffix identify the host root `https://$DEPLOY_HOST`; the
  `/mcp`-suffixed documents identify exactly `https://$DEPLOY_HOST/mcp` with the
  configured team domain in `authorization_servers`. For MCP, take the exact
  `resource_metadata` URL from the `/mcp` 401 challenge and fetch it with the same
  anonymous curl options; its `resource` must be `https://$DEPLOY_HOST/mcp`.

  ```sh
  for path in /.well-known/oauth-protected-resource \
    /.well-known/oauth-protected-resource/mcp \
    /.well-known/cloudflare-access-protected-resource \
    /.well-known/cloudflare-access-protected-resource/mcp \
    /.well-known/oauth-authorization-server; do
    curl -q --max-time 15 -sS -i -H 'Cookie:' -H 'Authorization:' "https://$DEPLOY_HOST$path"
  done
  ```

- [ ] Read back both Access applications, DCR settings and Worker `ACCESS_AUDS`;
  compare them with A. Anonymous probes alone cannot verify configuration or any
  pending signed-in check in B.

## Migration from split mode

Use the **same** app name, stage, account, zone, SST state and Worker component.
Set `hostname` to the existing `dashboardHostname`, set `legacyMcpHostname` to
the existing `mcpHostname`, then remove both split fields. Keep all other config
unchanged. Example transition (reserved values only):

```json
{ "dashboardHostname": "dashboard.example.com", "mcpHostname": "mcp.example.com" }
```

becomes:

```json
{ "hostname": "dashboard.example.com", "legacyMcpHostname": "mcp.example.com" }
```

These snippets show only the host fields; the other required settings remain.
Do not change the dashboard hostname as part of this migration. A different host
would change the existing domain/application arguments and defeat the safe plan.

| Mode | Dashboard app / policy / domain | Host-wide MCP app / policy / domain | Path MCP app / policy |
| --- | --- | --- | --- |
| Split | `DashboardAccess` / `DashboardPolicy` / `DashboardDomain` | `McpAccess` / `McpPolicy` / `McpDomain` | None |
| Single, fresh | `DashboardAccess` / `DashboardPolicy` / `DashboardDomain` | None | `McpAccess` / `McpPolicy` |
| Single + legacy | Original `Dashboard*`, same arguments | Original `Mcp*`, same arguments | New `McpPathAccess` / `McpPathPolicy` |

For split → single + legacy, the intended plan creates only the path app/policy
and updates the Worker binding/code. Existing Access apps, policies and custom
domains keep their logical names and arguments. No new domain is needed because
the dashboard host already routes to the same Worker. Offline tests compare those
resource arguments directly. **Unverified:** an actual provider/state `sst diff`;
review a later authorized plan and stop if any existing app, policy, domain or DO
would be replaced/deleted. Existing clients keep their original MCP URL and AUD;
on the legacy host the Worker now deliberately denies all non-`/mcp` paths.
Move clients to `https://<host>/mcp` only after real discovery/login acceptance.

Rollback: revert private config to split mode, remove the newly added path
app/policy through the reviewed stack plan and redeploy the previous Worker
version with its previous audience binding. Remove any newly created custom
domain only if an installation actually added one; this migration adds none.
Never remove the original `DashboardDomain` or `McpDomain`. The DO namespace,
class migration, store key and data remain untouched. Retiring the legacy host
later is a separate deliberate removal after all clients move, not part of this
creates-only migration.

## Setup, permissions and installer

The implemented [one-command setup](setup.md#one-command-self-hosted-setup)
checks the toolchain before interactive prompts or API calls, runs read-only
API preflight before dependency installation or SST commands, and creates private
project configuration. Follow that guide for inputs, prerequisite checks and plan
review.
The SST plan can initialize its R2 state backend; applying the application plan
requires explicit deployment consent.

Interactive setup requires a **[Cloudflare user API token](https://developers.cloudflare.com/fundamentals/api/get-started/token-formats/#verify-a-token)**.
Account-owned API tokens are not verified by the installer and are unsupported
and unverified for this flow.
Token verification sends `GET /user/tokens/verify` with
`Authorization: Bearer <token>` and requires HTTP `200`, `success === true` and
`result.status === 'active'`. See the
[deployment token permissions](setup.md#minimal-deployment-token) for the scoped
grants, including Access Organizations Read and Identity Providers Read.
Preflight cannot prove every later SST write permission or successful IdP login.

See [setup troubleshooting](setup.md#setup-troubleshooting) for secure token
retries and failures with the phase, command, redacted cause and log location.
Use the [wildcard DNS diagnostics](setup.md#distinguish-wildcard-dns-from-an-occupied-hostname)
to distinguish DNS answers from exact records and Worker Custom Domain bindings;
an absent DNS record alone does not prove availability.

Follow the [manual provider and client steps](setup.md#manual-provider-and-client-steps)
for zone activation, Zero Trust enrollment, IdP configuration, token creation,
the actual IdP login email, dashboard login and client consent.
**Unverified:** Free-plan payment-method requirements and API creation of a new
organization. An optional broad token-minting bootstrap is only a proposal and
is not the default; it is unnecessary for this graph.

Supplied `callbackUris` must be exact, accepting the ChatGPT fixed callback
`https://chatgpt.com/connector_platform_oauth_redirect` and per-connector
`https://chatgpt.com/connector/oauth/<id>`. Cloudflare Access Managed OAuth does not
advertise RFC 9207 `authorization_response_iss_parameter_supported`, so new ChatGPT
connectors use per-connector callback IDs unknown before creation. Exact-only DCR
therefore rejects a fresh connector.

For a new ChatGPT setup, opt in with the
[ChatGPT config example](setup.md#exact-mcp-callbacks), deploy through the normal
reviewed process, then create the connector at `https://<host>/mcp`. For a clean
setup, the entry is `{ "client": "chatgpt", "connectorCallbackPattern": true }`;
`callbackUris` may be omitted or `[]` only with this ChatGPT opt-in.
`connectorCallbackPattern: true` is allowed only on the `chatgpt` entry and
defaults to `false`. It appends exactly
`https://chatgpt.com/connector/oauth/*` to the primary `/mcp` app's DCR allowlist:
`McpPath` in single+legacy mode, `Mcp` otherwise (including split mode). The legacy
host's `Mcp` app keeps only the exact callbacks, and Dashboard OAuth stays disabled.
A clean setup gives primary exactly `["https://chatgpt.com/connector/oauth/*"]`.
During migration, keep the existing exact URIs: legacy gets exactly the flattened
exact list, and primary gets that list plus the pattern once. With
`legacyMcpHostname`, an empty flattened exact list is a config error. No flag means
an unchanged graph. Every other client, and ChatGPT without the flag, still requires
at least one exact URI. Literal or encoded wildcards in `callbackUris` still fail.

The opt-in allows **any ChatGPT connector** callback ID to register. Access policy
and configured principals still gate login; enable it only if this registration
scope is acceptable. With the flag disabled, record and list each actual callback
URI. The native Codex callback format was verified with codex-cli 0.162.1 against
a local OAuth discovery and DCR fixture on 2026-11-28, without Cloudflare.
**Unverified:** Cloudflare Access acceptance of that exact loopback URI at DCR
and `/authorize` is pending live verification. See the
[native Codex setup](setup.md#native-codex) for the fixed port and exact callback.

## Remaining deployment acceptance

Use only a separately authorized test account/zone, sample data and sanitized
evidence. The anonymous observations above cover only the isolated test stage.
These remaining steps are not run by local gates:

1. Review the actual plan; deploy one host and verify Access app destinations,
   OAuth configuration, exact DCR restrictions and disabled alternate Worker URLs.
2. Repeat the anonymous checklist for your deployment and test negative DCR
   requests; configuration readback alone does not prove DCR enforcement.
3. Log in through the IdP; read data and observe a WebSocket update. Measure the
   cookie behavior after visiting `/mcp`.
4. Connect ChatGPT at `https://<host>/mcp`; record client/version/date and callback,
   test consent, refresh/reconnect, read, revisioned write, audit and live update.
   Swap real assertions in both directions and verify denial.
5. Exercise the existing-stack migration plan and legacy client continuity, then
   rollback without changing DO data. Tear down only test resources and read back
   their removal. Record any enrollment/billing step and exact token sufficiency.

Anonymous Access routing and discovery were observed as recorded in A. Signed-in
cookie behavior, real connector compatibility, real cross-audience assertion
rejection and provider update/migration behavior remain pending.

## Mounting behind a relay

Set the Worker's `BASE_PATHS` JSON binding by exact public hostname, independently
of `ACCESS_AUDS`. For example (reserved values only):

```text
BASE_PATHS = { "relay.example.invalid": "/supervisor" }
ACCESS_AUDS = {
  "relay.example.invalid": { "dashboard": ["relay-dashboard-audience"] },
  "supervisor.example.invalid": {
    "dashboard": ["dashboard-audience"],
    "mcp": ["mcp-audience"]
  }
}
```

Work Relay forwards the original request through its service binding unchanged:
method, path including `/supervisor/`, query, body and all headers including
`Cf-Access-Jwt-Assertion`. It adds no headers. Only Supervisor strips the prefix,
exactly once, before exact route matching. No request header selects the mount.
Work Relay owns the 308 redirect from `/supervisor` to `/supervisor/`.

On a configured host only `<prefix>/` and paths below it are accepted. Unprefixed
paths, `/supervisorX`, repeated `/supervisor/supervisor/...` and
`/supervisor/mcp*` return 404. Prefixes use slash-separated letters, digits, `_`
or `-`; a trailing slash is normalized. Invalid configuration fails closed with
500. A missing hostname entry (or empty value) keeps the existing root behavior
and HTML unchanged, even when another hostname has a prefix configured.

Supervisor injects one `<meta name="supervisor-base" content="/supervisor/">`.
The client resolves assets, data, release checks, same-origin WebSockets, record
links and attachment URLs under that public base. Omitting the `mcp` audience
also disables `/mcp` on a root-mounted dashboard-only host. Service-token
assertions (`common_name`) remain forbidden (403) on authenticated routes.
With `ATTACHMENTS_ENABLED=true`, the prefixed dashboard-only host can read
attachments using its dashboard audience. The root-mounted upload/MCP host keeps
the existing requirement for disjoint dashboard and MCP audiences.
`waitingOnYou` uses the verified issuer + subject or normalized email.

These bindings document a separately configured relay integration; the local
synthetic tests make no Access, DNS or deployment changes.
