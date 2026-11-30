# karakeep-flaresolverr

A Bun service that exposes the five FlareSolverr v3.5.2 `/v1` commands using an
existing Chrome DevTools endpoint, such as the one provided by Karakeep. Applications
can fetch rendered pages, submit forms, take screenshots, wait out Cloudflare and
DDoS-Guard verification challenges, return an embedded Cloudflare Turnstile token when
a request sets `tabs_till_verify`, and keep a tab open across requests in a named
session. Access-denial pages are reported as errors. It performs ordinary browser
navigation.

The default response includes the site's HTTP status and headers. For clients that
depend on Selenium's exact response fields and request behavior, set
`FLARESOLVERR_STRICT_COMPAT=true`. Review the cookie and proxy behavior before enabling
it on an existing deployment. [Compatibility details](#differences-from-flaresolverr-352).
Changes per release are in [CHANGELOG.md](CHANGELOG.md).

## Versions

- `version` on the index and in command responses is the **compatibility target**, `3.5.2`. It is a plain
  semver string so clients that parse FlareSolverr's version keep working. It does not
  mean full parity; see [Differences from FlareSolverr 3.5.2](#differences-from-flaresolverr-352).
- The **adapter's own version** (`package.json`, currently 0.10.0) is in the
  `X-Adapter: karakeep-flaresolverr/<version>` header on every response, and in default mode
  also in `adapter.version` on `GET /`.

## Run

```sh
bun install
bun run start            # listens on 127.0.0.1:8191
```

### Environment

| Variable             | Default                     | Meaning |
|----------------------|-----------------------------|---------|
| `HOST`               | `127.0.0.1`                 | Bind address (upstream defaults to `0.0.0.0`). See [Exposure](#exposure). |
| `PORT`               | `8191`                      | Listen port, as upstream. |
| `CHROME_ENDPOINT`    | `http://127.0.0.1:9222` | Chrome remote-debugging endpoint. |
| `FLARESOLVERR_STRICT_COMPAT` | `false` | Use v3.5.2 response fields, request validation, form encoding, cookie navigation and session proxy selection. `true` or `false`. |
| `MAX_CONCURRENCY`    | `2`                         | Pages rendered at once; extra requests queue inside their deadline. |
| `MAX_SESSIONS`       | `10`                        | Named sessions that can exist at once (upstream has no limit). |
| `DEFAULT_TIMEOUT_MS` | `60000`                     | Deadline when a request has no `maxTimeout` (or `maxTimeout < 1`). |
| `MAX_TIMEOUT_MS`     | `2147483647`                    | Larger `maxTimeout` values are clamped to this. |
| `MAX_BODY_BYTES`     | `1048576`                   | Largest request body accepted. |
| `PROXY_URL`          | none                        | Upstream setting. Default forward proxy for requests and sessions that don't name one. `http://`, `https://`, `socks4://` or `socks5://`. |
| `PROXY_USERNAME`     | none                        | Upstream setting. Proxy credentials for `PROXY_URL` (not for SOCKS). |
| `PROXY_PASSWORD`     | none                        | Upstream setting. |
| `DISABLE_MEDIA`      | `false`                     | Upstream setting. Default for `disableMedia`. Only `true` (any case) enables it. |
| `LOG_LEVEL`          | `info`                      | Upstream setting. `debug`, `info`, `warning` or `error`. |
| `LOG_HTML`           | `false`                     | Upstream setting. With `LOG_LEVEL=debug`, log the HTML each response returns. |
| `LOG_FILE`           | unset                       | Append logs to this file as well as stdout. A relative path starts at the service's working directory. In Docker, mount a directory writable by uid 1000 and use a path in it. |
| `TEST_URL`           | unset                       | Load a configured HTTP(S) URL at startup in an isolated context. Use a URL that Chrome can reach. |
| `LANG`               | inherited                   | Set the language in adapter-owned contexts. For example, `de_DE.UTF-8` selects `de-DE`. An unset or `C` locale uses the browser default. |
| `TZ`                 | inherited                   | Set the time zone in adapter-owned contexts, for example `Europe/Berlin`. |
| `PROMETHEUS_ENABLED` | `false`                     | Upstream setting. Start the [Prometheus exporter](#prometheus-exporter). |
| `PROMETHEUS_PORT`    | `8192`                      | Upstream setting. Exporter port. |
| `PROMETHEUS_HOST`    | `HOST`                      | Not upstream (which binds `0.0.0.0`). Exporter bind address. |
| `CAPTCHA_SOLVER`     | none                        | Accepted for compatibility. FlareSolverr v3.5.2 ships no working external solver adapters, so this is a no-op; embedded Turnstile tokens are returned only when a request sets `tabs_till_verify`. |
| `BROWSER_WAIT_TIMEOUT` | `1`                       | Upstream setting. Seconds to poll a detected challenge before pressing the verification keys again. |
| `IGNORE_CERTIFICATE_ERRORS` | `false`              | Not upstream. `true` makes adapter-owned tabs accept invalid TLS certificates. See [Chrome and TLS](#chrome-tls-and-the-parity-boundary). |

Numeric settings are decimal integers; surrounding whitespace is ignored and a blank value
means "unset". Adapter flags (`FLARESOLVERR_STRICT_COMPAT`, `IGNORE_CERTIFICATE_ERRORS`)
accept only `true` or `false`; upstream's flags treat anything but `true` as false.

Use a stable HTTP endpoint you control for `TEST_URL`. A navigation or connection
failure stops startup before the API begins listening. With `TEST_URL` unset, the
API can start while Chrome is offline. Use `/ready` to check the connection.

Karakeep controls Chrome's launch mode; `HEADLESS` on this adapter has no effect. In
adapter-owned contexts only, a `HeadlessChrome` user agent is normalized to `Chrome`;
Karakeep's own tabs and browser process are unchanged. `BROWSER_WAIT_TIMEOUT` applies to
challenge waits for every request; `tabs_till_verify` only adds embedded Turnstile token
extraction. Ordinary requests use `maxTimeout` and `waitInSeconds`.

### Logging

Every record goes to stdout as one line in upstream's format,
`%(asctime)s %(levelname)-8s %(message)s` (for example `2026-01-02 03:04:05 INFO     ...`), in
local time (`TZ`), and to `LOG_FILE` when it is set. Upstream's debug format also prints a
thread id; this single-threaded service does not. The adapter does not log request bodies
(upstream logs each `/v1` body, including cookies and proxy credentials, at `INFO`). URLs in
error and startup logs lose their credentials, query and fragment. `LOG_HTML=true` with
`LOG_LEVEL=debug` logs the HTML a response returns under its redacted URL; upstream logs the
page source before challenge handling, also for `returnOnlyCookies`.

### Exposure

The API has no authentication and makes Chrome fetch any `http(s)` URL it is given,
including addresses on your LAN as Chrome sees them, optionally through any proxy the
caller names. Callers can list and reuse all named sessions, so they must trust each
other with session cookies. Leave `HOST` on loopback unless the clients are on another
machine. On a trusted LAN only, set `HOST=0.0.0.0` (or the host's LAN IP) and firewall
the port to the hosts that need it.

### systemd (user unit)

```sh
mkdir -p ~/.config/systemd/user ~/.config/karakeep-flaresolverr
cp systemd/karakeep-flaresolverr.service ~/.config/systemd/user/
cp .env.example ~/.config/karakeep-flaresolverr/env    # edit as needed
systemctl --user daemon-reload
systemctl --user enable --now karakeep-flaresolverr
loginctl enable-linger "$USER"                         # optional: run while logged out
```

The unit expects the checkout at `~/flaresolver-proxy` and Bun at `~/.bun/bin/bun`.
Edit `WorkingDirectory` and `ExecStart` if yours are somewhere else.

### Docker

The image is published to `ghcr.io/karilaa-dev/flaresolver-proxy`.

| Tag | Follows |
|-----|---------|
| `main` | Every push to `main`. |
| `v0.10.0` (each release's exact tag) | That GitHub Release's tagged commit. |
| `latest` | Updated together with the exact tag on every published GitHub Release, including prereleases. |

Images from `v0.10.0` on are `linux/amd64` and `linux/arm64` indexes. The older `v0.9`
image is amd64-only and predates strict compatibility and persistent session tabs.

The image runs Bun as the unprivileged `bun` user (uid 1000) and listens on
`0.0.0.0:8191` inside the container. It declares port 8192 for the optional exporter, as
upstream's image does. It contains no Chrome: point `CHROME_ENDPOINT` at an
existing Chrome's remote-debugging port. Use an IP address in that URL; Chrome refuses
DevTools HTTP requests whose `Host` is a name other than `localhost`.

```sh
docker run -d --name flaresolver-proxy --restart unless-stopped \
  -p 8191:8191 -e CHROME_ENDPOINT=http://CHROME_IP:9222 \
  ghcr.io/karilaa-dev/flaresolver-proxy:latest
```

All variables in [Environment](#environment) apply. The container's health check probes
`/health` (liveness); if you change `HOST` inside the container, keep it reachable on
`127.0.0.1` or the check fails. Publish the port only to trusted hosts ([Exposure](#exposure)).

Check it is up and can reach Chrome:

```sh
curl -fsS http://SERVER_IP:8191/health   # {"status":"ok"}: the service is running
curl -sS  http://SERVER_IP:8191/ready    # {"status":"ok"}: Chrome answered over CDP; 503 otherwise
curl -sS --json '{"cmd":"request.get","url":"https://example.com","maxTimeout":30000}' \
  http://SERVER_IP:8191/v1 | head -c 300
```

Build locally with `docker build -t flaresolver-proxy .`; `docker build --target test .`
runs the typecheck and unit tests.

### Unraid

The template is [`unraid/flaresolver-proxy.xml`](unraid/flaresolver-proxy.xml). It uses
bridge networking, maps port `8191/TCP`, and pulls `:latest`. Select `:v0.10.0` to pin this release or
`:main` to follow branch builds.

1. On the Unraid server, save the template where Unraid looks for user templates:

   ```sh
   wget -O /boot/config/plugins/dockerMan/templates-user/my-flaresolver-proxy.xml \
     https://raw.githubusercontent.com/karilaa-dev/flaresolver-proxy/main/unraid/flaresolver-proxy.xml
   ```

2. In **Docker → Add Container**, choose **flaresolver-proxy** from the **Template**
   list (under *User templates*).
3. Set **Chrome endpoint** to the Chrome container's remote-debugging URL, for example
   `http://CHROME_IP:9222` (the Chrome container's IP on its Docker network, or the
   server's IP if Chrome publishes 9222 on the host). Apply.
4. Check readiness from any machine that can reach the server:
   `curl http://SERVER_IP:8191/ready` should return `{"status":"ok"}`. A `503` means the
   service runs but can't reach Chrome; check the endpoint and the container log.

Clients such as Prowlarr then use `http://SERVER_IP:8191` as the
FlareSolverr URL.

## API

Routing follows upstream's Bottle app. Paths are percent-decoded before routing
(`/%68ealth` is `/health`). Unknown paths return
`404 {"error":"Not found: '/path'","status_code":404}`, naming the decoded path in Python's
quoting, and wrong methods return `405 {"error":"Method not allowed.","status_code":405}`
with an `Allow` header. `HEAD` is answered like `GET`. `Allow` is `GET, HEAD` for the `GET`
routes in default mode and `GET` in strict mode, as Bottle sends it.

### `GET /`

```json
{
  "msg": "FlareSolverr is ready!",
  "version": "3.5.2",
  "userAgent": "Mozilla/5.0 ...",
  "adapter": { "name": "karakeep-flaresolverr", "version": "0.10.0", "compatibility": "Partial FlareSolverr 3.5.2 /v1 API. ..." }
}
```

`userAgent` is the user agent adapter-owned tabs send and every solution reports: Chrome's
own user agent, read once per CDP connection, with only the `HeadlessChrome/` token
normalized to `Chrome/` (upstream likewise strips "Headless"). It is `null` if Chrome can't
be reached within 5 s. Strict mode returns only `msg`, `version` and `userAgent`, as
upstream; the adapter then identifies itself in the `X-Adapter` header only.

### `GET /health` and `GET /ready`

`/health` always returns `200 {"status":"ok"}`, a liveness check as upstream.
`/ready` (not in upstream, kept in both modes) returns `200 {"status":"ok"}` when Chrome
answers a fresh CDP round trip within 5 s, otherwise `503 {"status":"error","message":"..."}`.

### `POST /v1`

Send JSON with `Content-Type: application/json`.

```sh
curl --json '{"cmd":"request.get","url":"https://example.com"}' http://127.0.0.1:8191/v1
```

Command responses include `status`, `message`, `startTimestamp`, `endTimestamp` and `version`.
A failed command returns HTTP 500 and an `Error: ...` message. A body whose content type is
not `application/json` (or `application/json-rpc`), or an empty body, is an empty command,
as upstream. Bodies over `MAX_BODY_BYTES` can receive Bun's HTTP 413 before command dispatch.

| Body | Default mode | Strict mode (as upstream's Bottle app) |
|------|--------------|----------------------------------------|
| Invalid JSON | `400 {"error":"Invalid JSON","status_code":400}` | `500 {"error":"(400, 'Invalid JSON')"}` |
| JSON over 102400 bytes | Accepted up to `MAX_BODY_BYTES` | `500 {"error":"(413, 'Request entity too large')"}` |
| `false`, `null`, `0`, `""`, `[]` | Error envelope: `Request body must be a JSON object.` | Empty command: `Request parameter 'cmd' is mandatory.` |
| Any other non-object | Error envelope: `Request body must be a JSON object.` | `500 {"error":"Request body must be a JSON object."}` (upstream: a Python error text) |

#### `request.get` / `request.post`

| Field                 | Type    | Notes |
|-----------------------|---------|-------|
| `url`                 | string  | Required. `http` or `https` only. |
| `postData`            | string  | Required for `request.post`, rejected for `request.get`. `application/x-www-form-urlencoded`, submitted as an ordinary form POST. |
| `maxTimeout`          | number  | Total deadline in ms. Missing or `< 1` means `DEFAULT_TIMEOUT_MS`; above `MAX_TIMEOUT_MS` is clamped. It covers queueing, context creation, navigation, `waitInSeconds` and serialization. The command deadline governs the socket while Chrome is working. Default mode accepts numeric strings and fractional values; strict mode applies Python's `int()` (see [Differences](#differences-from-flaresolverr-352)). |
| `session`             | string or number | Reuse the session's tab, including cookies, local storage and origin-scoped session storage. Unknown IDs are created on first use. `7142` and `"7142"` are different sessions. `null`, `""` and `0` mean no session. |
| `session_ttl_minutes` | number  | Replace an older session before navigation. This clears its cookies and tab storage. See [Proxies](#proxies) for routing in each mode. |
| `proxy`               | object  | `{"url": "...", "username"?: "...", "password"?: "..."}`. See [Proxies](#proxies). |
| `cookies`             | array   | See [Cookies](#cookies). |
| `returnOnlyCookies`   | boolean | Leave out `response` and `headers`, and skip `waitInSeconds` (as upstream). |
| `returnScreenshot`    | boolean | Add `solution.screenshot` (a base64 PNG of the viewport). |
| `disableMedia`        | boolean | Block images, media, fonts and stylesheets for this request. Defaults to `DISABLE_MEDIA`. |
| `waitInSeconds`       | number  | Extra wait after `load` before capturing the page. Skipped for `returnOnlyCookies`. |
| `tabs_till_verify`    | number  | `request.get` only. Number of Tab presses needed to reach an embedded Turnstile checkbox. The solver presses Tab that many times, presses Space and clicks a visible "Verify you are human" button. The resulting token is returned as `solution.turnstile_token`. Ignored by `request.post`, as upstream. Challenge waiting does not require this field. |

In default mode, booleans also accept `"true"`/`"false"` and `0`/`1`. Requests on the same
session run one at a time.

Success:

```json
{
  "status": "ok",
  "message": "Page rendered by Chrome.",
  "solution": {
    "url": "https://example.com/",
    "status": 200,
    "headers": { "content-type": "text/html" },
    "response": "<!DOCTYPE html>...",
    "cookies": [{ "name": "...", "value": "...", "domain": "...", "path": "/", "expires": 1900000000.5,
                  "expiry": 1900000000, "httpOnly": false, "secure": true, "sameSite": "Lax",
                  "session": false, "size": 12 }],
    "userAgent": "Mozilla/5.0 ...",
    "turnstile_token": null
  },
  "startTimestamp": 1700000000000, "endTimestamp": 1700000000450, "version": "3.5.2"
}
```

- `url`, `status`, `headers` and `response` describe one committed main-frame document: the
  final hop of a redirect chain, never a 204/205 that Chrome didn't commit. When the page
  navigates itself, for example with a meta refresh during `waitInSeconds`, they describe
  the page it ends on; if it navigates while it is being read, the new document is read.
- `cookies` are the cookies Chrome would send to that URL, read after the HTML and the
  screenshot.
- `turnstile_token` is the Turnstile token when the request set `tabs_till_verify` and the
  solver found one, otherwise `null`.

Strict mode returns upstream's fields in upstream's order (`url`, `status`, `userAgent`,
`turnstile_token`, `headers`, `response`, `screenshot`, `cookies`) with `status` 200 and
empty `headers`, and captures like upstream: `url` before `waitInSeconds`, the HTML,
screenshot and cookies after it.

#### Cookies

Request cookies take `{name, value, domain?, path?, url?, expires?, expiry?, httpOnly?, secure?, sameSite?}`,
so both this service's output and upstream's Selenium-style cookies (`expiry` in whole
seconds) can be sent back. Extra fields such as `size` and `session` are ignored.

- With `domain`, the cookie is set for that domain at `path` (default `/`).
- With `url`, the cookie uses its hostname and its directory unless an explicit path is supplied.
- With neither, it is a host-only cookie for the request URL's host at `path`
  (default `/`), like Selenium's `add_cookie` on the current page.
- Omitting `expires`/`expiry` or setting it to `-1` creates a session cookie. A value of zero expires it. `sameSite` is
  case-insensitive (`Strict`, `Lax`, `None`). Chrome's own cookie rules still apply; for
  example, Chrome drops `SameSite=None` without `secure`.
- A request cookie replaces the same-name cookies the request URL can see, such as a stale
  one on a narrower path, as upstream's `delete_cookie(name)` does. Same-name cookies on
  paths or domains the URL cannot see, and all other cookies, are kept.
- The whole array is validated before Chrome is touched. If Chrome refuses a cookie, the jar
  is restored and the request fails.

Response cookies carry both shapes: CDP's `expires` (`-1` for session cookies), `size`
and `session`, plus Selenium's integer `expiry` for persistent cookies.

Strict mode takes cookies as Selenium's `add_cookie` does, with its exact types: `name` and
`value` strings, `path` and `domain` strings, `secure` and `httpOnly` booleans, `expiry` a
non-negative integer and `sameSite` exactly `Strict`, `Lax` or `None`. Other values fail with
ChromeDriver's message, for example
`Error: Error solving the challenge. Message: invalid argument: invalid 'expiry'`, before any
navigation.

#### Proxies

Proxies are ordinary forward proxies, set per browser context with Playwright's
built-in `proxy` option. There is no rotation, fallback or retry through another route:
if the proxy fails, the request fails (`net::ERR_PROXY_CONNECTION_FAILED`).

- `proxy.url` must include the scheme: `http://`, `https://`, `socks4://` or
  `socks5://`. Credentials go in `username`/`password`, not in the URL. Chrome can't
  authenticate to SOCKS proxies, so SOCKS with credentials is an error.
- `proxy` that is missing, `null`, `{}` or has a `null`/empty `url` (Prowlarr sends
  `{"url":null,"username":null,"password":null}`) means "no explicit proxy".
- A `proxy` is validated only when a browser context is created with it. A request for a
  session that already exists, and a `sessions.create` for an existing ID, ignore it, so a
  malformed proxy there does not fail the request, as upstream.
- Precedence for a request without `session`: the request's `proxy`, else `PROXY_URL`,
  else direct.
- By default a session gets its proxy when it is created, from `sessions.create`'s `proxy` or from
  the `request.*` call that creates it, else `PROXY_URL`. Later requests on the session
  use that proxy and ignore their own `proxy`. TTL rotation keeps it.
- **Strict mode** mirrors upstream's implicit creation and TTL replacement. Both go
  direct, including when `PROXY_URL` is set, and never look at the request's `proxy`. For
  sessions that must stay behind a proxy across expiry, use the default mode. An explicit
  `sessions.create` can select a proxy in either mode.
- Loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) bypass the proxy, as with Chrome's
  `--proxy-server`.

#### `sessions.create`, `sessions.list`, `sessions.destroy`

```json
{"cmd": "sessions.create", "session": "optional-id", "proxy": {"url": "http://127.0.0.1:3128"}}
  → {"status":"ok","message":"Session created successfully.","session":"optional-id"}
{"cmd": "sessions.list"}  → {"status":"ok","message":"","sessions":["optional-id"]}
{"cmd": "sessions.destroy", "session": "optional-id"}  → {"status":"ok","message":"The session has been removed."}
```

If you leave out the ID on create, the service generates a random UUID (version 4; upstream
uses version 1, which embeds the host's MAC address and time). Creating an ID that already
exists returns `"Session already exists."` (its proxy is unchanged). Destroying an unknown
ID fails with `Error: The session doesn't exist.` IDs are listed as they were sent, strings
and numbers. `sessions.create` and `sessions.destroy` also run under `maxTimeout`.

#### Legacy fields

`headers`, `userAgent`, `returnRawHtml` and `download` were removed in FlareSolverr v2.
As upstream, they are accepted, logged as a warning and ignored.

#### Verification and access-denial pages

Cloudflare and DDoS-Guard verification challenges are handled like upstream
FlareSolverr v3.5.2 for `request.get` and `request.post`, with or without a session and
with `returnOnlyCookies`. Once the committed main-frame document shows a challenge, the
adapter polls it for up to `BROWSER_WAIT_TIMEOUT`, presses Tab and Space (and clicks a
visible "Verify you are human" button) when the challenge is still there, and repeats
until it clears or the request deadline expires. A cleared challenge reports
`"message": "Challenge solved!"`.

A markerless `cf-mitigated: challenge` response, such as a stripped or static page,
fails fast, and a challenge that never clears fails with the request deadline:

```json
{
  "status": "error",
  "message": "Error: Site requires verification (Cloudflare challenge, cf-mitigated: challenge); this adapter could not clear the challenge.",
  "startTimestamp": 1700000000000, "endTimestamp": 1700000000450, "version": "3.5.2"
}
```

The HTTP status is `500` with no `solution`. The adapter also checks the final
document for recognizable Cloudflare verification and access-denial pages and
DDoS-Guard verification pages. Cloudflare access-denial pages are errors; other
DDoS-Guard denials can be returned as ordinary HTTP responses. Detection is deliberately
conservative: every positive needs the vendor's own response headers, a matching status and
the vendor's page structure. A title alone (upstream reacts to any page titled
`Just a moment...` or starting with `Access denied`), an embedded widget, or a site's own
`403`/`429` is not a challenge or a denial.

A `request.get` that sets `tabs_till_verify` additionally extracts an embedded Turnstile
token. When the document contains `input[name="cf-turnstile-response"]`, the adapter
presses Tab the requested number of times, presses Space, and clicks a visible "Verify
you are human" button, retrying until a response input holds a token different from the
one it held before the click. Every matching input is watched, so a page with several
widgets (one invisible, one interactive) still yields the token of the widget that was
solved; upstream reads only the first input. The token is returned as
`solution.turnstile_token`. Challenge waiting itself does not require this parameter,
and `request.post` ignores it, as upstream.

### Prometheus exporter

With `PROMETHEUS_ENABLED=true`, metrics are served on `PROMETHEUS_HOST:PROMETHEUS_PORT`
(any path, e.g. `/metrics`) as prometheus_client serves upstream's:

- `flaresolverr_request_total{domain,result}` counter and `flaresolverr_request_created`.
- `flaresolverr_request_duration{domain}` histogram, buckets `0, 10, 25, 50, +Inf`
  seconds, and `flaresolverr_request_duration_created`.
- The Prometheus text format by default; OpenMetrics 1.0.0 when the `Accept` header asks for
  `application/openmetrics-text` (with prometheus_client's content types and `# EOF`), gzip
  with `Accept-Encoding: gzip`, and `?name[]=...` to select samples. `GET` only; `OPTIONS`
  returns `Allow: OPTIONS,GET` and other methods `405`. Numbers are formatted as
  prometheus_client formats them (`1.0`, `1.7e+09`).
- Standard `process_*` metrics for the Bun service: CPU time, resident memory and start
  time, plus virtual memory and open-file counts and limits where `/proc` is readable.
  Python's `python_info` and `python_gc_*` have no equivalent and are not exported.

`result` follows upstream's mapping of the message: errors are `error`, a request that
cleared a challenge reports `Challenge solved!` and counts as `solved`, and strict mode's
`Challenge not detected!` counts as `not_detected`. An ordinary render counts as `unknown`
in default mode, whose message is `Page rendered by Chrome.`.

Default mode counts every `/v1` call that reached the command parser; `domain` is the final
URL's host, else the request URL's host, else `unknown`. Strict mode counts as upstream's
exporter does: `domain` is urllib's hostname of the solution URL, else of the request URL
(`None` for a URL without a host, `unknown` without a URL), and requests upstream's exporter
cannot read are not counted (bodies that are not JSON objects, invalid or oversized JSON).

## Differences from FlareSolverr 3.5.2

Set `FLARESOLVERR_STRICT_COMPAT=true` at service startup for clients that depend
on FlareSolverr v3.5.2's Selenium behavior. The choice applies to all callers.

| Behavior | Default | Strict compatibility |
|----------|---------|----------------------|
| Successful solution | Committed document's real status and headers | `200` and `{}`, as reported by v3.5.2 |
| `GET /` | Adds the `adapter` object | Upstream's three fields |
| Response cookies | Chrome fields plus Selenium's integer `expiry` | Selenium cookie fields, with `expiry` only for persistent cookies |
| Input cookie types | Coerced: string booleans, numeric strings, any-case `sameSite`, `expiry` or `expires` | Selenium's exact types; `expiry` only |
| Requests with input cookies | Install cookies before navigation | Navigate first, install cookies, then navigate again. **A POST with input cookies submits the form twice.** |
| Form encoding | Standard URL-encoded fields, including a field named `submit` | Upstream's percent encoding, literal-plus handling, and omission of fields named `submit` |
| `maxTimeout` | Numbers and numeric strings, fractional ms kept; ignored by `sessions.list` | Python `int()` for every command: booleans count, floats truncate, other strings fail |
| Other booleans | `true`/`false`, `"true"`/`"false"`, `0`/`1` | Python truthiness (`"false"` is true) |
| `waitInSeconds`, `session_ttl_minutes` | Numbers and numeric strings; negative means none | Numbers and booleans; a string fails; a negative TTL replaces the session on every request |
| Validation order | `url` first | `maxTimeout`, then `cmd`, then `postData` before `url` |
| Capture after `waitInSeconds` | URL, status, headers, HTML and cookies of the final document | URL before the wait; HTML, screenshot and cookies after it |
| Fragment-only navigation in a session | Loads a new document | Stays in the same document, as ChromeDriver |
| Content viewport | Playwright's 1280x720 | Upstream's 1920x993 |
| Session created by a request | Request proxy or `PROXY_URL` | Direct connection |
| Session replaced on TTL expiry | Retains the session proxy | Direct connection |
| `disableMedia` | Matches resource types such as images and stylesheets | Uses upstream's image, stylesheet and font URL patterns |
| Body, routing and exporter details | See the tables above | Bottle's and prometheus_client's |

Strict-mode values that upstream rejects only after navigating (cookie types, a string
`waitInSeconds` or TTL) are rejected before navigation, with upstream's message; upstream has
already loaded the page, and installed the earlier cookies of an array, when it fails.
`tabs_till_verify` keeps the adapter's validation in both modes (a non-negative integer or
numeric string; upstream passes the raw value to Python's `range()`).

Both modes deliberately keep these differences; the paired conformance suite checks each
one against the pinned upstream image:

- **Navigation targets** are HTTP(S) only (no `data:`, `file:` or browser-internal URLs).
- **Navigation errors.** A `204`/`205` response, a Chrome-blocked port (`ERR_UNSAFE_PORT`), or a
  refused connection is an error. Upstream can return the previous page, a new tab page or
  Chrome's error page as a successful solution. A session stays usable after such an error.
- **TLS certificates are verified** (upstream launches Chrome with
  `--ignore-certificate-errors`); see [Chrome and TLS](#chrome-tls-and-the-parity-boundary).
- **`disableMedia` applies to its own request.** Upstream's block list stays on a session's
  browser for all later requests.
- **Verification and denial detection** needs the vendor's headers and page structure, not a
  title ([details](#verification-and-access-denial-pages)).
- **All-null proxy.** `{"url":null,"username":null,"password":null}` means "no explicit
  proxy" (`PROXY_URL`, else direct). Upstream fails such a request with a Python error.
- **Proxy credentials** are applied to the context's proxy. Upstream installs a Chrome
  extension per browser; in the pinned image it was not active for the request's first
  navigation, which went direct.
- **Form action and field names.** The form action is set from the DOM, so `%23` stays
  encoded (upstream's unescaped HTML turns it into a fragment), and quotes stay inside field
  names (upstream truncates the name at the quote).
- **Sessions**: generated IDs are UUID version 4; `MAX_SESSIONS` caps them; `true`, arrays and
  objects are refused as IDs; numbers serialize as JavaScript prints them (`1.0` is `1`).
- **Deadlines**: every command, including `sessions.create` and `sessions.destroy`, runs
  under `maxTimeout`, clamped to `MAX_TIMEOUT_MS`; queueing and context setup count; stalled
  Chrome teardown is bounded.
- **Bodies**: `MAX_BODY_BYTES` bounds every body; non-object JSON in strict mode gets the
  adapter's own `{error}` text instead of upstream's Python error text.
- **Metrics**: no `python_*` families; `process_*` describes the Bun process.
- **Logs**: request bodies are not logged and URLs are redacted ([Logging](#logging)).
- **Locale**: `LANG` is normalized to a BCP 47 tag (`en_US.UTF-8` → `en-US`) for the
  context's language and `Accept-Language`; upstream passes the raw value to Chrome's
  `--accept-lang`.

Verification errors take precedence over successful-response formatting.
`turnstile_token` is `null` unless the request sets `tabs_till_verify` and the solver
obtains one. For Turnstile, the only deliberate difference from upstream is that every
`cf-turnstile-response` input is watched, not just the first.

## Chrome, TLS and the parity boundary

- **Chrome is Karakeep's.** Its version, launch flags (headless mode, sandbox, GPU, window
  size), extensions and certificate store belong to Karakeep's Chrome. The adapter changes
  none of them and sets nothing browser-wide; at startup it logs Chrome's version and user
  agent, and warns when Chrome runs headless. The conformance suite pins
  `chromedp/headless-shell` 158 for the adapter and compares it with upstream's image, which
  bundles its own Chromium (152 at the pinned digest) under Xvfb. Results that depend on the
  browser build, its flags or the network (including verification challenges) are outside
  what parity can promise.
- **Adapter-owned contexts only.** User agent, locale, time zone, viewport and the optional
  certificate override are Playwright context options, applied per context or per tab.
- **Readiness.** `/health` reports the service; `/ready` reports a live CDP round trip.
  With `TEST_URL`, startup waits for one successful navigation before listening.
- **TLS.** Certificates are verified by default, in both modes. `IGNORE_CERTIFICATE_ERRORS=true`
  makes adapter-owned tabs accept invalid certificates, for example for a self-signed service
  on your LAN. It uses Chrome's per-tab DevTools override, so Karakeep's tabs and contexts
  created without it keep verifying; the integration suite checks that isolation against a
  self-signed fixture. Anyone who can intercept the adapter's traffic can then impersonate
  any site, so use it only on networks you trust. A CA you trust belongs in Chrome's own
  certificate store.
- **Schemes.** Only `http` and `https` URLs are navigated.

## How it treats Karakeep's Chrome

- It connects with `connectOverCDP(..., { noDefaults: true })`, so Karakeep's default
  context and tabs get no emulation overrides.
- Browser contexts isolate cookies, tabs and proxy settings.
  - Without `session`, the context is temporary and closed when the request ends,
    including on error or timeout.
  - With `session`, normal requests reuse one tab in the context. This retains
    `sessionStorage` for a site between requests. Destroying or replacing the
    session closes that tab and clears its storage.
- Playwright attaches its debugger to Chrome targets, including existing pages. The
  adapter creates, navigates and closes pages only in its own contexts, and closes any
  extra tab (popup) a page opens in one of those contexts.
- Its contexts are created with `disposeOnDetach`. If the CDP connection drops, Chrome
  disposes them, the service forgets the matching sessions, and the next request
  reconnects.
- A CDP operation that stalls (context, tab or session creation) ends with the request's
  deadline; closing a context or tab is waited for at most 5 s. The request then releases
  its navigation slot and its session's queue, and a context Chrome creates late is closed
  instead of being published as a session.
- On `SIGTERM`/`SIGINT`, the service closes its own contexts and then closes only the
  WebSocket. Chrome keeps running.
- When a deadline passes or the HTTP client disconnects, the in-flight page is closed.
  The next request in that session opens a fresh tab with the session's existing cookies.

### Headless Chrome

Karakeep's `karakeep-chrome` runs with `--headless=new` and reports a `HeadlessChrome`
user agent. For each adapter-owned context, the adapter reads Chrome's own user agent
and replaces only `HeadlessChrome/` with `Chrome/`. This applies to both the HTTP
`User-Agent` header and `navigator.userAgent`; it does not modify Karakeep's default
context, existing tabs or launch flags. `GET /` and solutions report the same normalized
value, and a headless browser logs an informational warning at startup.

With that normalization, the real RuTracker login page cleared its Cloudflare challenge
and returned the login form in a test using Karakeep's Chrome 158 headless flags. No
separate FlareSolverr or Xvfb container is required for that browser configuration.
Challenge decisions can still depend on Chrome version, network and source IP, so a
headful Chrome under a virtual display remains a fallback if another site refuses
headless Chrome.

## Tests

```sh
bun run typecheck
bun run test                                       # unit tests, no Chrome needed
FIXTURE_HOST=127.0.0.1 bun run test:integration    # for Chrome running on this same host
CONFORMANCE_CHROME=container CONFORMANCE_MODES="strict default" bun run test:conformance
```

The unit tests include a synthetic CDP connection whose operations stall, to check that
deadlines release slots and session queues and that late contexts are closed.

The integration suite starts temporary fixtures on `FIXTURE_HOST`, an address of this
machine that Chrome can reach, on random ports: an HTTP site, a self-signed HTTPS site and
two forward-proxy stubs (one requiring Basic credentials) that answer for a fake host
themselves, so a loaded page proves Chrome went through the proxy. It exercises redirects,
204s after load, cookies (paths, expiry, stale-cookie replacement, rollback, read order),
form POST, a 403 "challenge-looking" page and a 429 returned as received,
`cf-mitigated: challenge` errors for markerless responses, challenge waiting for GET and POST,
Turnstile `tabs_till_verify` solving, meta-refresh with `waitInSeconds`, a page that keeps
navigating while it is captured, screenshots and viewports, `disableMedia` with deadlines, a
deadline longer than the HTTP server's idle timeout, sessions and TTL, numeric session IDs,
per-request/session/`PROXY_URL` proxy precedence including malformed proxies, strict-mode
capture and fragment navigation, the certificate override's isolation, a service start with
`TEST_URL` and redacted logs, CDP reconnects, and the check that Chrome's page targets are
unchanged afterwards.

`scripts/conformance.sh` starts a pinned Chrome for the adapter and the upstream
FlareSolverr v3.5.2 Docker image (both by digest), then runs the adapter once per mode in
`CONFORMANCE_MODES` (`strict`, `default`) against both. Every case sends the same requests
to local fixtures and proxy stubs and compares raw HTTP status, bodies and `Allow`, the `/`
schema, cookies, form bytes and request counts, redirects and waits, sessions and deadlines,
screenshots and the exporters. Each documented difference above is a declared exception
whose check asserts the difference itself. `CONFORMANCE_ADAPTER_IMAGE=IMAGE` tests a built
image instead of the working tree (after `scripts/live-image.sh`, a live startup check), and
`CONFORMANCE_INTEGRATION=1` also runs the integration suite against the same Chrome. To
compare through an existing Chrome, set `CHROME_ENDPOINT` and `FIXTURE_HOST` instead of
`CONFORMANCE_CHROME`. The fixture address must be reachable from both browsers. Reports for
each mode are written to `CONFORMANCE_REPORT_DIR`.

CI runs the integration suite and both conformance modes on every pull request. Publishing
an image requires the amd64 build to pass `scripts/smoke-image.sh`, `scripts/live-image.sh`,
the integration suite and both conformance modes, and the arm64 build to pass the emulated
smoke test, before anything is pushed.
