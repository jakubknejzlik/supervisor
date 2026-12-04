# OAuth uploader CLI

The uploader uses its own public OAuth registration and grant. It reads, hashes,
and base64-encodes content inside the CLI process, then sends one `upload_file`
tool call to the exact HTTPS `/mcp` endpoint after MCP initialization. Only a
metadata receipt appears on stdout. Node 22 or later is required; the uploader
uses Node built-ins and adds no runtime dependencies.
Run `supervisor login --help`, `supervisor upload --help` or
`supervisor logout --help` for command usage. The existing setup dispatch,
including top-level `--help` usage and its exit status 1, is preserved; use
`supervisor setup --help` for setup help.

**Live OAuth qualification is pending S6.** Local HTTPS integration tests do not
prove Cloudflare's acceptance of the HTTP loopback callback, account-wide DCR
allowlist scoping, or live refresh/revocation. S1 does not deploy configuration,
change live Access, or enable attachments. Uploading requires the independently
configured server feature and a human with `supervisor:write`.

## Server configuration

Add this entry to the private deployment config's `mcpClients` array:

```json
{
  "client": "supervisor-uploader",
  "callbackUris": ["http://127.0.0.1:8791/callback"]
}
```

The callback is exact, independent of `allowLocalProbe`. Wildcards, `localhost`,
other ports, paths, queries, fragments and trailing slashes are rejected.
`allowAnyOnLocalhost` and `allowAnyOnLoopback` remain false. The callback is added
only to the canonical MCP application's DCR allowlist. Dashboard OAuth remains
disabled and the legacy MCP application's existing allowlist is unchanged.
Existing ChatGPT, Claude and local-probe entries keep their previous behavior.
See [setup](setup.md) and the [MCP contract](mcp-contract.md).

## Login and upload

```sh
supervisor login --server https://supervisor.example.invalid/mcp
supervisor upload ./report.pdf --task example:task --server https://supervisor.example.invalid/mcp
supervisor upload ./report.pdf --task example:task --server https://supervisor.example.invalid/mcp --name review.pdf --content-type application/pdf
supervisor upload ./screenshot.png --task example:task --server https://supervisor.example.invalid/mcp --content-type image/png
supervisor upload ./message.eml --task example:task --server https://supervisor.example.invalid/mcp --content-type message/rfc822
```

PNG, JPEG and WebP support image previews; EML supports an email preview. PDF
is download-only. Supply `--content-type` as above: MIME is not inferred from
the filename, and the default `application/octet-stream` has no preview.

Set `SUPERVISOR_SERVER` to the exact HTTPS MCP URL to omit `--server` on later
commands. There is no HTTP mode or TLS-verification override. Only the local
callback listener uses HTTP. The listener binds `127.0.0.1:8791` before opening
the system browser. If the browser opener fails, the authorize URL is printed
to stderr; open it on the same machine. Login expires after 300 seconds.

Discovery follows only the same-origin HTTPS `resource_metadata` URL from the
unauthenticated MCP 401 challenge. The challenge-linked PRM must describe the
exact `/mcp` resource; a host-root PRM is rejected. The authorization-server
issuer must match its metadata, all OAuth endpoints must share that issuer's
origin and PKCE S256 must be supported. This is a public client with no secret.
Both authorization and token requests include the exact MCP resource.

Upload paths must be regular files, with no symlink at the final path, containing
1 through 2,097,152 bytes. The CLI opens without following a symlink, verifies the
file descriptor and reads at most 2,097,153 bytes. An oversized or changed file
fails before any network request. The default name is the path's basename; the
default content type is `application/octet-stream`. An explicit content type is
trimmed and lowercased, with MIME parameters rejected.

A successful upload prints one JSON line with `{file, taskIds, version}`. The file
contains validated metadata (ID, name, size, SHA-256, content type, classification
and ready state), without content, credentials or internal object keys. A writer
does not need read permission to receive the receipt. Optional readback via
`list_task_files` requires `supervisor:read`.

## Local storage and retries

Private root: `${XDG_CONFIG_HOME:-$HOME/.config}/supervisor`.

- `oauth/<sha256(issuer + "\n" + resource)>.json`: public registration, validated
  endpoints, this client's tokens, expiry and a generation counter.
- `receipts/<fingerprint>.json`: only the upload's retry UUID. The fingerprint
  hashes canonical JSON of resource, task ID, effective name/content type, size
  and content SHA-256. Local paths are excluded.
- Per-entry `.lock` files serialize reads, writes, refresh and logout. A lock can
  be reclaimed when its owner PID is absent and it is over 30 seconds old.
  Old empty or partial orphan locks and orphan reclaimer files are also recovered
  automatically. New locks are published only after their owner record is complete;
  young incomplete files are treated as busy. Lock acquisition times out after
  60 seconds. A separate exclusive reclaimer prevents competing stale removals.

Private root and subdirectories must be owned by the current UID and exactly
0700; files must be owned by that UID and exactly 0600. Private components cannot
be symlinks. Existing insecure permissions are rejected, never repaired silently.
New components are created and verified with these modes regardless of umask.
Ancestors are resolved through `realpath` (including macOS symlinked ancestors),
owned by the current UID or root and not group/other writable; there is no sticky
exception. A normal 0755 `.config` or home directory is supported.

Cache replacement uses a same-directory temporary file, fsync and rename.
Concurrent refresh re-reads the cache under the lock; the next writer increments
the generation and retains a rotated refresh token (or the old token if omitted).
Access tokens refresh with a 60-second expiry margin. A 401 allows one refresh
and one retry, using a concurrently refreshed generation when available. A second
401 stops with `unauthorized`. An invalid or revoked grant drops tokens and
requires login.

Receipt creation writes and fsyncs a 0600 temporary file, then links it into the
final name without replacing an existing receipt. Concurrent identical attempts
share the persisted UUID. Network failures retain it; repeat the same command to
retry the same operation. Pending publication retries with bounded backoff
(0.2, 0.4, 0.8, 1.6 and 3.2 seconds), preserving that key. The receipt-state file is
removed only after the committed JSON receipt has been written successfully.
Changing name, MIME, task or server creates a different operation. A new command
after a successful printed receipt starts a new upload, even for identical bytes.

## Logout

```sh
supervisor logout --server https://supervisor.example.invalid/mcp
```

Logout is **local only**: it waits for the cache lock, then deletes this server's
registration and tokens. It makes no discovery or revocation request. Revoke the
session or app grant in Cloudflare Access separately. Remote revocation against
a verified issuer endpoint may follow S6 live discovery in a later slice. Logout
does not remove pending upload retry receipts. An upload that subsequently finds
no cache entry stops with `login_required`.

## Troubleshooting

Errors use fixed typed codes and locally defined hints; raw provider bodies are
never printed. Do not paste token caches or file bytes into reports.

| Error | Action |
|---|---|
| `registration_rejected: server config lacks supervisor-uploader client` | Have the operator verify the canonical MCP allowlist and pending S6 qualification. |
| `callback_port_in_use` | Close the process occupying 127.0.0.1:8791 and retry login. |
| `login_timeout`, `state_mismatch`, `authorization_failed` | Start a new login and complete its own browser flow. |
| `login_required: run supervisor login` | Authorize this uploader again. |
| `insecure_storage` | Inspect ownership, permissions and symlinks before correcting storage manually. |
| `lock_timeout` | Wait for the current command; inspect a stale lock only after confirming no owner process runs. |
| `file_too_large`, `file_changed`, `invalid_path` | Use a stable regular file of at most 2 MiB without a symlink. |
| `attachments_disabled: attachments not enabled` | Ask the operator about the server feature; S1 leaves it off by default. |
| `forbidden`, `insufficient_scope` | Verify the MCP app audience and human write capability. |
| `network_error`, `upload_pending`, `lease_held` | Repeat the same upload command; its persisted key is retained. |
| `idempotency_conflict` | Stop and inspect the command's effective metadata; never force key reuse for changed metadata. |
| `resource_mismatch`, `issuer_mismatch`, `invalid_endpoint`, `pkce_required` | Fix server discovery configuration; there is no insecure bypass. |

## Operator dashboard acceptance

After deploying with attachments enabled, create synthetic tasks and upload a PNG
and a deliberately hostile HTML EML through MCP. Keep the original bytes to compute
their SHA-256 values. The EML should contain readable headers/body, an external image
or fetch probe, and a script/event handler that sets
`window.__attachmentScriptExecuted = true`. Obtain an authenticated Playwright
`storageState` file separately. This harness never logs in or handles credentials.
Keep that file and all evidence private and outside version control.

Create a JSON fixture manifest using the actual synthetic IDs, names, hashes, and
expected readable EML text (replace the placeholders):

```json
{
  "taskId": "SYNTHETIC_TASK_ID",
  "files": [
    { "kind": "png", "fileId": "PNG_FILE_ID", "name": "Synthetic.png", "sha256": "LOWERCASE_SHA256" },
    { "kind": "eml", "fileId": "EML_FILE_ID", "name": "Synthetic.eml", "sha256": "LOWERCASE_SHA256", "headers": { "subject": "Synthetic subject" }, "body": "Readable synthetic body" }
  ],
  "shared": { "otherTaskId": "OTHER_SYNTHETIC_TASK_ID", "fileId": "PNG_FILE_ID" }
}
```

Set `DASHBOARD_BASE_URL` to the explicit HTTPS dashboard URL (including any path
prefix), and `DASHBOARD_STORAGE_STATE` to the operator's state file path. There is no
endpoint default. Run with the existing absolute browser cache path:

```sh
node scripts/e2e-remote-dashboard.mjs --manifest ./fixture-manifest.json --out ./acceptance-evidence
```

`--base-url` and `--storage-state` override those environment variables. All projects
from `playwright.config.mjs` run: desktop, mobile WebKit, and mobile Chromium.
Named steps check the task list, Live connection, both previews, readable email,
script/remote-load isolation, viewport overflow, exact download hashes, and anonymous
preview/download denial in a fresh context without storageState. Unexpected preview
requests are intercepted and aborted before leaving the browser.

Optionally add `--shared-unlink` after linking the selected file to both manifest
tasks. After the viewport checks, the harness pauses in the terminal: unlink only
the original association through MCP, then type `UNLINKED`. It verifies the removed
association returns 404 and the other task still previews/downloads the file. The
harness itself performs no MCP mutations. Add `--sign-out` to check the English and
Czech footer link and keyboard access in every project; the final step clicks Sign
out and reopens the dashboard in the same context, requiring Access authentication
and rejecting dashboard HTML. This invalidates the supplied session, so run it last.

The output directory is mode 0700. `summary.json` records project/step results;
on failure, `<step>.json` and a full-page `<step>.png` use step names prefixed
with the project name. Failure JSON includes assertion message, stack, current URL,
last response status and redacted headers, console errors, and screenshot path.
Cookies, authorization and `cf-access-*` headers are redacted. Treat URLs, console
messages, screenshots and fixture content as private. A failure stops the run with
a nonzero exit code; fix it and use a new evidence directory for the next run.

Local regression coverage uses the same synthetic Worker/R2/SQLite runtime as the
attachments e2e and a local HTTP session adapter. It produces storageState locally,
checks all preview/permission/shared steps across the project matrix, and verifies
navigation to the logout path only. It does **not** verify Access session invalidation
or any deployed instance:

```sh
bun run build:assets
bunx --no-install playwright test remote-dashboard.spec.mjs --project=desktop
```
