/** Log redaction: URLs lose credentials, query and fragment, wherever they appear in a message. */

/** Drop credentials, query and fragment from a URL before it is logged. */
export function redactUrl(raw: string) {
  try {
    const u = new URL(raw);
    const auth = u.username || u.password ? "***@" : "";
    return `${u.protocol}//${auth}${u.host}${u.pathname}${u.search ? "?***" : ""}`;
  } catch {
    return "<invalid URL>";
  }
}

/** Redact every URL inside a message (Playwright, CDP and Chrome errors quote them). */
export const redactText = (text: string) => text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>()]+/gi, redactUrl);
