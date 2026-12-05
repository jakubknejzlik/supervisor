# Dashboard workspace

The existing plain JavaScript UI is bundled from `src/app.js`, `src/style.css`,
`index.html` and the two public icons. Run all commands at repository root.
The build embeds UI assets only; the authenticated Worker provides records at
`/api/data.json` and invalidation at `/api/ws`. Desktop/mobile coverage is under
`test/e2e`. Client policy tests live under `test`.

Agent tabs derive from current record actors or projects, including live updates.
Every attention affordance consumes the Worker's verified per-viewer projection.
Complete English/Czech dictionaries live in `packages/core/src/locales`. The
EN / CZ control remembers a valid saved selection, then uses the authenticated
server locale (weighted Accept-Language) or static navigator fallback. Generated
labels and Intl dates rerender without reloading; source record text stays intact.

## WebSocket close timing

The measured delay is after the WebSocket close handshake, while the browser waits
for the local runtime to close TCP. It is inherent to this workerd/Miniflare and
browser pairing, rather than the dashboard reconnect timer. The server sends its
close frame promptly, the browser replies promptly, and the Durable Object's
`webSocketClose` callback runs promptly. The workerd entry socket sends no TCP FIN
before the browser gives up waiting. Miniflare's `ready` URL is that workerd socket;
its Node WebSocket adapter is not the browser-facing endpoint in these tests.

Chromium waits for server TCP shutdown after replying to a close frame, with a
[two-second fallback](https://github.com/chromium/chromium/blob/2c1f58a3c0483917ba8211f8c0cca2b07052c94c/net/websockets/websocket_channel.cc#L61-L70).
Linux WebKit uses [libsoup's WebSocket connection](https://github.com/WebKit/WebKit/blob/61812077d03f37e06e791f0d48fef24d7678d510/Source/WebKit/NetworkProcess/soup/WebSocketTaskSoup.cpp#L148-L155),
whose [TCP shutdown fallback is five seconds](https://github.com/GNOME/libsoup/blob/0f0802e487480c1ab72720aedc126165ccbf15d7/libsoup/websocket/soup-websocket-connection.c#L470-L497).
That seconds-based GLib timer can coalesce. macOS WebKit has a different network
backend and does not reproduce the Linux delay.

The original [PR #49 CI run](https://github.com/jakubknejzlik/supervisor/actions/runs/46265846361)
tested head `0cc04806d36730ab9f5b0c18b3a459e49e5ef1ea`. Its attachments
`PHASE_TIMING` records native close near 2003–2006 ms for Chromium and 4878–5752 ms
for Linux WebKit 27.2. The prefixed scenario's 2880–2886 / 5909–5929 ms numbers
are **poll observation times**, not native event timestamps. Its native timestamps
were page-relative, without calibration to the server close call. The prefixed
scenario now also reports calibrated `serverClose` and per-page `clientClose`.

`live.spec.mjs` adds `close-runtime` and `close-tcp-fin-control` diagnostics using
a transparent local TCP tap. Both use the real authenticated dashboard and
hibernating Durable Object, with synthetic fixtures and upgrades held during
measurement. The control forwards identical bytes but sends TCP FIN after both
close frames. It changes no product code or infrastructure.

Example local `PHASE_TIMING` values in ms from the close RPC call, with Miniflare
5.20261119.0-beta / workerd 1.20261119.1 on macOS:

| Browser / scenario | Server close | Server close frame | Client reply frame | Native client close |
| --- | ---: | ---: | ---: | ---: |
| Chromium 159.0.8154.6 desktop / runtime | 2.586 | 2.712 | 2.920 | 2148.408 |
| Chromium desktop / FIN control | 1.487 | 1.480 | 1.543 | 1.748 |
| Chromium 159.0.8154.6 mobile / runtime | 0.847 | 1.420 | 1.617 | 2150.078 |
| Chromium mobile / FIN control | 1.450 | 1.975 | 2.057 | 4.982 |
| WebKit 27.2 macOS mobile / runtime | 1.304 | 2.097 | 2.333 | 1.940 |
| WebKit macOS mobile / FIN control | 1.466 | 2.104 | 3.702 | 2.243 |

`serverEnd` was null in every case: no upstream TCP EOF had arrived when native
close was observed. The server callback also completed within milliseconds.
Clock calibration uncertainty is reported alongside each measurement; differences
smaller than that uncertainty do not establish ordering. FIN removes Chromium's
wait, identifying the transport shutdown as the cause. The Linux backend's timer
explains its longer wait; the new control will measure that backend in Linux CI.

The dashboard cannot force a peer TCP FIN through the browser WebSocket API.
Changing retry backoff or calling `close()` again cannot remove this native wait.
The current dashboard protocol and production path therefore stay unchanged.
This finding applies to the tested local transport; it does not establish hosted
Cloudflare behavior. The diagnostic tolerates a future runtime that completes TCP
shutdown itself, while asserting prompt close frames, the server callback, and
native close within two seconds for the FIN control.

To reproduce after installing the pinned dependencies and Playwright browsers:

```sh
bun run build:assets
bunx --no-install playwright test apps/dashboard/test/e2e/live.spec.mjs --grep 'WebSocket close transport timing|prefixed unchanged'
SUPERVISOR_TEST_ATTACHMENTS=true bunx --no-install playwright test apps/dashboard/test/e2e/live.spec.mjs apps/dashboard/test/e2e/attachments.spec.mjs --grep 'WebSocket close transport timing|prefixed unchanged|missed changes are recovered|natural reconnect timing'
```

`PHASE_TIMING` remains in stdout and Playwright annotations. New live diagnostics
include browser version, platform, and, in GitHub Actions, `ci.run` and `ci.headSha`
(the PR head from the event payload, rather than the synthetic merge SHA). Use
that exact run link and head when reviewing CI evidence. The linked PR #49 run
above is baseline evidence, not a run of this change.
