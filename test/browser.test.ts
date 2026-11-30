/**
 * Browser plumbing against a synthetic CDP connection: stalled Chrome operations must end with the
 * request's deadline, release the navigation slot and the session queue, and clean up whatever Chrome
 * creates late. No Chrome and no network are used.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config";
import { acquireSlot, disconnect, limits, sessionIds, transport } from "../src/browser";
import { handle } from "../src/server";

const headless = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36";
const hang = () => new Promise<never>(() => {});

interface FakeContext {
  closed: number;
  close(): Promise<void>;
  isClosed(): boolean;
  on(): void;
  once(): void;
  newPage(): Promise<never>;
}

/** A context whose tab never opens; `close` decides how closing behaves. */
function fakeContext(close: () => Promise<void> = async () => {}): FakeContext {
  const context: FakeContext = {
    closed: 0,
    async close() { context.closed++; return close(); },
    isClosed: () => context.closed > 0,
    on: () => {},
    once: () => {},
    newPage: hang,
  };
  return context;
}

/** A connected browser whose newContext() is decided by the test. */
function fakeBrowser(newContext: () => Promise<FakeContext>, versionAgent = headless) {
  const contexts: Array<Promise<FakeContext>> = [];
  return {
    contexts,
    browser: {
      isConnected: () => true,
      once: () => {},
      close: async () => {},
      newBrowserCDPSession: async () => ({
        send: async () => ({ userAgent: versionAgent, product: "HeadlessChrome/158.0.0.0" }),
        detach: async () => {},
      }),
      newContext: () => {
        const created = newContext();
        contexts.push(created);
        return created;
      },
    },
  };
}

const v1 = async (body: unknown) => {
  const started = Date.now();
  const res = await handle(new Request("http://local/v1", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  return { http: res.status, body: (await res.json()) as any, ms: Date.now() - started };
};

/** True when a navigation slot is free right now. */
const slotFree = async () => {
  try {
    const release = await acquireSlot(AbortSignal.timeout(50));
    release();
    return true;
  } catch {
    return false;
  }
};

const saved = { connect: transport.connect, teardownMs: limits.teardownMs, maxConcurrency: config.maxConcurrency, strict: config.strictCompat };
let current: ReturnType<typeof fakeBrowser>;
const use = (fake: ReturnType<typeof fakeBrowser>) => {
  current = fake;
  transport.connect = async () => fake.browser as any;
};

beforeEach(async () => {
  await disconnect();
  limits.teardownMs = 100;
  config.maxConcurrency = 1;
});

afterEach(async () => {
  await disconnect();
  transport.connect = saved.connect;
  limits.teardownMs = saved.teardownMs;
  config.maxConcurrency = saved.maxConcurrency;
  config.strictCompat = saved.strict;
});

describe("stalled CDP operations", () => {
  test("a context Chrome never creates ends with the deadline, frees the slot and is closed when it arrives", async () => {
    const late = Promise.withResolvers<FakeContext>();
    use(fakeBrowser(() => late.promise));
    const r = await v1({ cmd: "request.get", url: "http://fixture.test/", maxTimeout: 150 });
    expect(r.http).toBe(500);
    expect(r.body.message).toBe("Error: Timeout after 0.15 seconds.");
    expect(r.ms).toBeLessThan(1000);
    expect(await slotFree()).toBe(true);
    const context = fakeContext();
    late.resolve(context);
    await Bun.sleep(10);
    expect(context.closed).toBe(1);
  });

  test("a close that never returns cannot hold the navigation slot past the teardown bound", async () => {
    const context = fakeContext(hang);
    use(fakeBrowser(async () => context));
    const r = await v1({ cmd: "request.get", url: "http://fixture.test/", maxTimeout: 150 });
    expect(r.body.message).toBe("Error: Timeout after 0.15 seconds.");
    await Bun.sleep(limits.teardownMs + 50);
    expect(context.closed).toBe(1);
    expect(await slotFree()).toBe(true);
    // The next request gets the slot and fails on its own deadline, not later.
    const next = await v1({ cmd: "request.get", url: "http://fixture.test/", maxTimeout: 150 });
    expect(next.body.message).toBe("Error: Timeout after 0.15 seconds.");
    expect(next.ms).toBeLessThan(1000);
  });

  test("a session whose context arrives after its deadline is never published, and its queue moves on", async () => {
    const late = Promise.withResolvers<FakeContext>();
    let calls = 0;
    use(fakeBrowser(() => (++calls === 1 ? late.promise : hang())));
    const first = await v1({ cmd: "request.get", session: "stalled", url: "http://fixture.test/", maxTimeout: 150 });
    expect(first.body.message).toBe("Error: Timeout after 0.15 seconds.");
    expect(sessionIds()).not.toContain("stalled");
    const context = fakeContext();
    late.resolve(context);
    await Bun.sleep(10);
    expect(context.closed).toBe(1);
    expect(sessionIds()).not.toContain("stalled");
    // The same session is not blocked behind the abandoned creation.
    const second = await v1({ cmd: "request.get", session: "stalled", url: "http://fixture.test/", maxTimeout: 150 });
    expect(second.body.message).toBe("Error: Timeout after 0.15 seconds.");
    expect(second.ms).toBeLessThan(1000);
    expect(sessionIds()).toEqual([]);
  });

  test("sessions.create that times out leaves no session behind; a late context is closed", async () => {
    const late = Promise.withResolvers<FakeContext>();
    use(fakeBrowser(() => late.promise));
    const r = await v1({ cmd: "sessions.create", session: "late", maxTimeout: 100 });
    expect(r.body.message).toBe("Error: Timeout after 0.1 seconds.");
    const context = fakeContext();
    late.resolve(context);
    await Bun.sleep(10);
    expect(context.closed).toBe(1);
    expect((await v1({ cmd: "sessions.list" })).body.sessions).toEqual([]);
  });

  test("destroying a session whose close stalls returns promptly and frees its ID", async () => {
    const stuck = fakeContext(hang);
    let created = 0;
    use(fakeBrowser(async () => (++created === 1 ? stuck : fakeContext())));
    expect((await v1({ cmd: "sessions.create", session: 7 })).body).toMatchObject({ message: "Session created successfully.", session: 7 });
    const destroyed = await v1({ cmd: "sessions.destroy", session: 7 });
    expect(destroyed.body.message).toBe("The session has been removed.");
    expect(destroyed.ms).toBeLessThan(limits.teardownMs + 500);
    const again = await v1({ cmd: "sessions.create", session: 7 });
    expect(again.body.message).toBe("Session created successfully.");
    expect(again.ms).toBeLessThan(500);
  });

  test("an abandoned session request does not block the next request on that session", async () => {
    const context = fakeContext();
    use(fakeBrowser(async () => context));
    await v1({ cmd: "sessions.create", session: "busy" });
    // The session's tab never opens: the request ends on its deadline, the queue is released.
    const r = await v1({ cmd: "request.get", session: "busy", url: "http://fixture.test/", maxTimeout: 120 });
    expect(r.body.message).toBe("Error: Timeout after 0.12 seconds.");
    const destroyed = await v1({ cmd: "sessions.destroy", session: "busy", maxTimeout: 1000 });
    expect(destroyed.body.message).toBe("The session has been removed.");
  });
});

describe("sessions and proxies without Chrome work", () => {
  test("numeric and string IDs are distinct sessions, listed as sent", async () => {
    use(fakeBrowser(async () => fakeContext()));
    await v1({ cmd: "sessions.create", session: 7142 });
    await v1({ cmd: "sessions.create", session: "7142" });
    expect((await v1({ cmd: "sessions.list" })).body.sessions).toEqual([7142, "7142"]);
    expect((await v1({ cmd: "sessions.destroy", session: 7142 })).body.message).toBe("The session has been removed.");
    expect((await v1({ cmd: "sessions.list" })).body.sessions).toEqual(["7142"]);
  });

  test("a malformed proxy is ignored where upstream ignores it and rejected where it would be used", async () => {
    let made = 0;
    use(fakeBrowser(async () => { made++; return fakeContext(); }));
    const bad = { url: "invalid-malformed-url" };
    expect((await v1({ cmd: "sessions.create", session: "p" })).body.message).toBe("Session created successfully.");
    // Duplicate create: upstream returns the existing session without looking at the proxy.
    expect((await v1({ cmd: "sessions.create", session: "p", proxy: bad })).body)
      .toMatchObject({ status: "ok", message: "Session already exists.", session: "p" });
    // A fresh create would use it.
    const fresh = await v1({ cmd: "sessions.create", session: "q", proxy: bad });
    expect(fresh.body.message).toBe("Error: 'proxy.url' is not a valid URL; include the scheme, e.g. http://127.0.0.1:8888.");
    // A one-off request would use it (before any context is created).
    const before = made;
    const oneOff = await v1({ cmd: "request.get", url: "http://fixture.test/", proxy: bad });
    expect(oneOff.body.message).toContain("'proxy.url' is not a valid URL");
    expect(made).toBe(before);
    // Default mode: an implicit session creation would use it, so it fails and no session appears.
    const implicit = await v1({ cmd: "request.get", session: "r", url: "http://fixture.test/", proxy: bad });
    expect(implicit.body.message).toContain("'proxy.url' is not a valid URL");
    expect(sessionIds()).toEqual(["p"]);
  });

  test("strict mode: implicit session creation never uses the request proxy, so a malformed one is ignored", async () => {
    config.strictCompat = true;
    const options: unknown[] = [];
    use(fakeBrowser(async () => fakeContext()));
    current.browser.newContext = ((opts: unknown) => { options.push(opts); return Promise.resolve(fakeContext()); }) as any;
    const r = await v1({ cmd: "request.get", session: "s", url: "http://fixture.test/", proxy: { url: "invalid-malformed-url" }, maxTimeout: 150 });
    expect(r.body.message).toBe("Error: Error solving the challenge. Timeout after 0.15 seconds."); // the fake tab never opens
    expect(sessionIds()).toEqual(["s"]);
    expect((options[0] as { proxy?: unknown }).proxy).toBeUndefined();
    expect(options[0]).toMatchObject({ viewport: { width: 1920, height: 993 } });
  });
});

describe("user agent", () => {
  test("GET / reports the user agent adapter contexts send; strict mode returns upstream's fields only", async () => {
    use(fakeBrowser(async () => fakeContext()));
    const root = async () => (await (await handle(new Request("http://local/"))).json()) as any;
    const normalized = headless.replace("HeadlessChrome/", "Chrome/");
    expect(await root()).toMatchObject({ msg: "FlareSolverr is ready!", version: "3.5.2", userAgent: normalized });
    config.strictCompat = true;
    const strict = await root();
    expect(Object.keys(strict)).toEqual(["msg", "version", "userAgent"]);
    expect(strict.userAgent).toBe(normalized);
  });

  test("the UA is read once per connection and contexts are created with it", async () => {
    let versions = 0;
    const options: Array<{ userAgent?: string }> = [];
    const fake = fakeBrowser(async () => fakeContext());
    const send = async () => { versions++; return { userAgent: headless }; };
    fake.browser.newBrowserCDPSession = async () => ({ send, detach: async () => {} }) as any;
    fake.browser.newContext = ((opts: { userAgent?: string }) => { options.push(opts); return Promise.resolve(fakeContext()); }) as any;
    use(fake);
    await v1({ cmd: "sessions.create", session: "a" });
    await v1({ cmd: "sessions.create", session: "b" });
    await handle(new Request("http://local/"));
    expect(versions).toBe(1);
    expect(options.map(o => o.userAgent)).toEqual([headless.replace("HeadlessChrome/", "Chrome/"), headless.replace("HeadlessChrome/", "Chrome/")]);
  });
});
