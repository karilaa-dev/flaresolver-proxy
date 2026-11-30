# Changelog

## 0.10.0

The first release with strict compatibility, persistent session tabs and multi-arch
(`linux/amd64`, `linux/arm64`) images. Strict compatibility stays opt-in
(`FLARESOLVERR_STRICT_COMPAT=true`); review the behavior changes below before enabling it.

### Behavior changes in the default mode

- **User agent.** `GET /`, every `solution.userAgent` and the `User-Agent` header of
  adapter-owned tabs report the same value: Chrome's own user agent with `HeadlessChrome/`
  normalized to `Chrome/`, read once per CDP connection. `GET /` no longer reports the raw
  headless token, and a page can no longer change the reported value by overriding
  `navigator.userAgent`.
- **Request cookies** replace the same-name cookies the request URL can see (for example a stale
  one on a narrower path), as upstream's `delete_cookie(name)` does. Same-name cookies on paths or
  domains the URL cannot see are kept. If Chrome refuses one of the cookies, the jar is restored and
  the request fails.
- **Response cookies** are read after the HTML and the screenshot, so cookies scripts set during
  `waitInSeconds` are included.
- **Proxies** are validated only when a browser context uses them. A malformed `proxy` on a request
  for an existing session, or on a duplicate `sessions.create`, is ignored as upstream ignores it.
- **Session IDs** may be JSON numbers; `7142` and `"7142"` are different sessions, and
  `sessions.list` returns them as sent. `0` means "no session", like `""` and `null`.
- **Routing** uses the percent-decoded path (`/%68ealth` is `/health`); a 404 names the decoded
  path in Python's quoting.
- **Logs** go to stdout in upstream's `%(asctime)s %(levelname)-8s %(message)s` format at every
  level (previously warnings and errors went to stderr without a prefix). URLs in error logs lose
  credentials, query and fragment. `LOG_HTML` needs `LOG_LEVEL=debug` and logs only the HTML a
  response returns, under its redacted URL.
- **Numeric settings** ignore surrounding whitespace; a blank value means "unset" instead of `0`,
  and only decimal integers are accepted (`1e3` and `0x10` are errors).
- **Prometheus exporter** negotiates OpenMetrics, gzips on request, filters with `name[]`, answers
  `OPTIONS` and refuses other methods with 405, and formats numbers as prometheus_client does
  (`1.7e+09`). The image declares port 8192.
- **Stalled Chrome.** Context creation, tab creation, CDP sessions and teardown are bounded by the
  request deadline (teardown by 5 s): a timed-out request releases its navigation slot and its
  session queue, and contexts Chrome creates late are closed, never published as sessions.
- **Capture.** A page that navigates while it is read is read again, so `url`, `status`, `headers`
  and `response` always describe one document.

### Strict compatibility changes

- `GET /` returns exactly `msg`, `version` and `userAgent`; the adapter identifies itself in the
  `X-Adapter` header. Responses use `Content-Type: application/json` and Bottle's `Allow` values.
- Bottle's body handling: invalid JSON and JSON bodies over 102400 bytes are HTTP 500
  `{"error": "(400, 'Invalid JSON')"}` / `{"error": "(413, 'Request entity too large')"}`;
  falsy JSON is an empty command; other non-object JSON is HTTP 500 `{"error": ...}`. These
  responses are not counted by the exporter, as upstream.
- Upstream's controller order and types: `maxTimeout` is checked with Python's `int()` for every
  command (booleans count, floats truncate, `"x"` is an error even for `sessions.list`);
  `request.post` checks `postData` before `url`; `returnOnlyCookies`, `returnScreenshot` and
  `disableMedia` use Python truthiness (`"false"` is true); a string `waitInSeconds` or
  `session_ttl_minutes` fails with upstream's message; a negative TTL replaces the session on every
  request; falsy session IDs mean "no session".
- Cookies need Selenium's exact types (`expiry` a non-negative integer, `sameSite` exactly
  `Strict`/`Lax`/`None`, booleans as booleans) and fail with ChromeDriver's messages. The array is
  validated before navigating (upstream navigates and installs earlier cookies first).
- A fragment-only navigation in a session stays in the same document, as ChromeDriver's `get()`.
- With `waitInSeconds`, `url` is the URL before the wait; HTML, screenshot and cookies are read after
  it, as upstream.
- The content viewport is upstream's 1920x993.
- Leading byte-order marks in form fields are kept.
- Exporter labels follow urllib (a URL without a host is `None`), and requests upstream's exporter
  cannot parse are not counted.

### Unchanged, documented exceptions

See "Differences from FlareSolverr 3.5.2" in the README: HTTP(S)-only navigation, explicit errors
for 204 and transport failures, certificate verification (opt-in `IGNORE_CERTIFICATE_ERRORS`),
per-request `disableMedia`, conservative verification and denial detection, the all-null proxy
fallback, form-action and quoted-name encoding, UUID v4 session IDs, `MAX_SESSIONS`, adapter-side
deadlines for every command, and Python-only metrics.

### CI

- Pull requests run the live integration suite and the paired conformance comparison with the
  adapter in both runtime modes.
- Publishing requires the built amd64 image to pass a live startup check, the live integration
  suite and the paired conformance comparison (both modes) in addition to the existing smoke tests
  for amd64 and emulated arm64.
