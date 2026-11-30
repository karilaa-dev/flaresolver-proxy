/**
 * Opt-in strict compatibility with FlareSolverr v3.5.2's ordinary client contract, and purely passive
 * identification of committed verification / access-denial pages. Nothing here interacts with a page.
 */
import { config } from "./config";

/* ---------- settings supplied by config.ts ---------- */

/** FLARESOLVERR_STRICT_COMPAT: mirror upstream's response shape and request semantics. Off by default. */
export const strictCompat = () => config.strictCompat === true;

/**
 * The User-Agent adapter-owned contexts send, and the one GET / and every solution report: Chrome's own
 * UA with only the `HeadlessChrome/` token normalized (upstream likewise strips "Headless"). Headful and
 * custom UAs are kept as they are.
 */
export const reportedUserAgent = (browserUserAgent: string) => browserUserAgent.replace("HeadlessChrome/", "Chrome/");

/** The content viewport FlareSolverr v3.5.2's Chrome (1920x1080 window under Xvfb) gives pages. */
export const upstreamViewport = { width: 1920, height: 993 };

/**
 * Options for adapter-owned contexts only, never Karakeep's default context: Playwright applies each one
 * per context or per tab (user agent, locale, time zone, viewport, certificate errors).
 */
export const contextEmulation = (browserUserAgent?: string) => {
  // Cloudflare refuses some challenges solely for the HeadlessChrome token. Keep every other part
  // of Chrome's own UA, and leave headful/custom UAs untouched (no emulation override at all).
  const userAgent = browserUserAgent && reportedUserAgent(browserUserAgent);
  return {
    ...(userAgent && userAgent !== browserUserAgent && { userAgent }),
    ...(config.locale && { locale: config.locale }),
    ...(config.timezoneId && { timezoneId: config.timezoneId }),
    ...(strictCompat() && { viewport: upstreamViewport }),
    ...(config.ignoreCertificateErrors && { ignoreHTTPSErrors: true }),
  };
};

/* ---------- upstream request.post form ---------- */

const hex = /^[0-9a-fA-F]{2}$/;

/**
 * Python's urllib.parse.unquote: %XX bytes decoded as UTF-8 with replacement; '+' and bad escapes kept.
 * Python's 'utf-8' codec keeps a byte-order mark, so the decoder must not strip one (ignoreBOM).
 */
export function pythonUnquote(s: string) {
  let out = "";
  let bytes: number[] = [];
  const flush = () => {
    if (bytes.length) out += new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(bytes));
    bytes = [];
  };
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && hex.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      flush();
      out += s[i];
    }
  }
  flush();
  return out;
}

/**
 * The fields of upstream's `_post_request` form, as (name, value) pairs before HTML/data-URL decoding:
 * a leading "?" is dropped, pairs split on "&" and the first "=", names and values unquoted (no "+" to
 * space), and a field named "submit" skipped.
 */
export function upstreamFormFields(postData: string): Array<[string, string]> {
  const query = postData && postData[0] !== "?" ? postData : postData ? postData.slice(1) : "";
  const fields: Array<[string, string]> = [];
  for (const pair of query.split("&")) {
    const eq = pair.indexOf("=");
    const name = pythonUnquote(eq < 0 ? pair : pair.slice(0, eq));
    if (name === "submit") continue;
    fields.push([name, eq < 0 ? "" : pythonUnquote(pair.slice(eq + 1))]);
  }
  return fields;
}

/**
 * Upstream builds this page and loads it as a data: URL, so Chrome's data-URL decoding, the HTML parser
 * and text-input value sanitization shape the submitted fields. The form's action is set from the DOM
 * (upstream interpolates the URL unescaped, which breaks URLs containing %23 or quotes).
 */
export function upstreamFormPage(postData: string) {
  let form = '<form id="hackForm" method="POST">';
  // Character references are part of upstream's form semantics. Encode literal delimiters
  // before the single HTML parse so a submitted name or value stays inside its attribute.
  const attribute = (text: string) => text.replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  for (const [name, raw] of upstreamFormFields(postData)) {
    form += `<input type="text" name="${attribute(name)}" value="${attribute(raw)}"><br>`;
  }
  form += "</form>";
  const html = `<!DOCTYPE html><html><body>${form}</body></html>`;
  return "data:text/html;charset=utf-8," + encodeURIComponent(html.toWellFormed());
}

/** Upstream's DISABLE_MEDIA list for Network.setBlockedURLs (whole-URL wildcard patterns, by extension). */
export const upstreamBlockedUrls = [
  "*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.bmp", "*.svg", "*.ico",
  "*.PNG", "*.JPG", "*.JPEG", "*.GIF", "*.WEBP", "*.BMP", "*.SVG", "*.ICO",
  "*.tiff", "*.tif", "*.jpe", "*.apng", "*.avif", "*.heic", "*.heif",
  "*.TIFF", "*.TIF", "*.JPE", "*.APNG", "*.AVIF", "*.HEIC", "*.HEIF",
  "*.css", "*.CSS",
  "*.woff", "*.woff2", "*.ttf", "*.otf", "*.eot",
  "*.WOFF", "*.WOFF2", "*.TTF", "*.OTF", "*.EOT",
];

/* ---------- Selenium cookies ---------- */

/** A cookie as Selenium's add_cookie takes it; ChromeDriver ignores other fields (e.g. `expires`). */
export interface SeleniumCookieInput {
  name: string; value: string; path?: string; domain?: string;
  secure?: boolean; httpOnly?: boolean; sameSite?: "Strict" | "Lax" | "None"; expiry?: number;
}

export interface CdpCookie {
  name: string; value: string; domain: string; path: string; expires: number;
  httpOnly: boolean; secure: boolean; session: boolean; sameSite?: string;
}

/** ChromeDriver's Get All Cookies entry: keys in its (sorted) order, `expiry` only for persistent cookies. */
export const seleniumCookie = (c: CdpCookie) => ({
  domain: c.domain,
  ...(!c.session && { expiry: Math.trunc(c.expires) }),
  httpOnly: c.httpOnly,
  name: c.name,
  path: c.path,
  sameSite: c.sameSite ?? "Lax",
  secure: c.secure,
  value: c.value,
});

/** ChromeDriver's page source: serialized doctype + documentElement.outerHTML. Runs in the page. */
export function chromedriverPageSource() {
  const root = document.documentElement;
  const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : "";
  return doctype + (root ? root.outerHTML : "");
}

/* ---------- passive verification / denial identification ---------- */

/** What the committed main-frame document shows; gathered without touching the page's behavior. */
export interface PageSignals {
  /** The document's readyState at the same instant the signals were read. */
  readyState?: DocumentReadyState;
  title: string;
  /** An inline script assigning window._cf_chl_opt (Cloudflare's challenge page bootstrap). */
  cfChallengeOptions: boolean;
  /** A /cdn-cgi/challenge-platform/.../orchestrate/ script (the challenge page loader, not the JSD beacon). */
  cfOrchestrate: boolean;
  /** Legacy challenge page structure (#challenge-form, #cf-challenge-running). */
  cfChallengeForm: boolean;
  /** Cloudflare's branded error page structure (#cf-error-details and its code label). */
  cfErrorPage: boolean;
  /** A reference to DDoS-Guard's /.well-known/ddos-guard/ check endpoints. */
  ddosGuardCheck: boolean;
}

/** Runs in the page's main frame. Reads the DOM only. */
export function collectSignals(): PageSignals {
  const scripts = Array.from(document.scripts);
  const inline = scripts.filter(s => !s.src).map(s => s.textContent ?? "");
  const refs = Array.from(document.querySelectorAll("script[src], link[href], img[src], iframe[src]"),
    e => e.getAttribute("src") ?? e.getAttribute("href") ?? "");
  const orchestrate = /\/cdn-cgi\/challenge-platform\/(?:h\/[a-z]\/)?orchestrate\//;
  return {
    readyState: document.readyState,
    title: document.title,
    cfChallengeOptions: inline.some(t => /\bwindow\._cf_chl_opt\s*=/.test(t)),
    cfOrchestrate: refs.some(r => orchestrate.test(r)) || inline.some(t => orchestrate.test(t)),
    cfChallengeForm: !!document.querySelector("form#challenge-form, #cf-challenge-running"),
    cfErrorPage: !!document.querySelector("#cf-error-details, div.cf-error-title span.cf-code-label span"),
    ddosGuardCheck: [...refs, ...inline].some(r => r.includes("/.well-known/ddos-guard/")),
  };
}

export interface Block { kind: "verification" | "denial"; vendor: "Cloudflare" | "DDoS-Guard"; evidence: string }

const one = (value: string | undefined) => (value ?? "").split("\n")[0].trim().toLowerCase();

/**
 * Conservative: every positive needs the vendor's own response headers, a matching HTTP status and the
 * vendor's page structure in the main document. A title or a word alone never matches, an embedded
 * widget (Turnstile iframe, JSD beacon) never matches, and generic error pages (5xx, 1xxx without a
 * denial title) are returned as received.
 */
export function classifyBlock(status: number, headers: Record<string, string>, s: PageSignals): Block | undefined {
  const server = one(headers.server);
  const title = s.title.trim();
  if (server === "cloudflare" || headers["cf-ray"] !== undefined) {
    const markers = [s.cfChallengeOptions, s.cfOrchestrate, s.cfChallengeForm].filter(Boolean).length;
    const challengeTitle = /^just a moment\.\.\.$/i.test(title) || /^attention required! \| cloudflare$/i.test(title);
    if ([403, 429, 503].includes(status) && (markers >= 2 || (markers === 1 && challengeTitle))) {
      return { kind: "verification", vendor: "Cloudflare", evidence: `Cloudflare challenge page, HTTP ${status}` };
    }
    const denialTitle = /^attention required! \| cloudflare$/i.test(title)
      || /^access denied \| .+ used cloudflare to restrict access$/i.test(title);
    if ([403, 429].includes(status) && denialTitle && s.cfErrorPage && markers === 0) {
      return { kind: "denial", vendor: "Cloudflare", evidence: `Cloudflare block page, HTTP ${status}` };
    }
  }
  if (server.includes("ddos-guard") && /^ddos-guard$/i.test(title) && s.ddosGuardCheck) {
    return { kind: "verification", vendor: "DDoS-Guard", evidence: `DDoS-Guard check page, HTTP ${status}` };
  }
  return undefined;
}

/** Raised when a verification page remains after the adapter waited and clicked, or has no challenge DOM. */
export class VerificationRequired extends Error {
  constructor(evidence = "Cloudflare challenge, cf-mitigated: challenge") {
    super(`Site requires verification (${evidence}); this adapter could not clear the challenge.`);
  }
}

/** Raised when the committed document is a vendor-branded access denial: a block, not a challenge. */
export class AccessDenied extends Error {
  constructor(readonly block: Block) {
    super(`Access denied by ${block.vendor} (${block.evidence}); this is a block, not a verification challenge.`);
  }
}

/** Upstream's own text for a Cloudflare denial, used in strict mode. */
export const upstreamDeniedMessage =
  "Cloudflare has blocked this request. Probably your IP is banned for this site, check in your web browser.";

/** `cf-mitigated: challenge` per Cloudflare's docs; repeated headers arrive joined by ", " or newlines. */
export const isCloudflareChallenge = (value: string | null | undefined) =>
  !!value && value.split(/[,\n]/).some(v => v.trim().toLowerCase() === "challenge");
