import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";
import { config } from "./config";

const levels = { debug: 10, info: 20, warning: 30, warn: 30, error: 40, critical: 50 } as Record<string, number>;
const names: Record<number, string> = { 10: "DEBUG", 20: "INFO", 30: "WARNING", 40: "ERROR", 50: "CRITICAL" };

const pad = (n: number) => String(n).padStart(2, "0");
/** Python logging's `%Y-%m-%d %H:%M:%S` in local time (TZ). */
export const timestamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** One LOG_FILE line in upstream's format: `%(asctime)s %(levelname)-8s %(message)s`. */
export const formatLine = (level: number, args: unknown[], now = new Date()) =>
  `${timestamp(now)} ${(names[level] ?? "INFO").padEnd(8)} ${format(...args)}\n`;

type Write = (...args: unknown[]) => void;
export interface Sinks { log: Write; warn: Write; error: Write }

export function createLogger(level: string, sinks: Sinks = console, now = () => new Date()) {
  const threshold = levels[level] ?? levels.info;
  let fd: number | undefined;
  let path: string | undefined;

  const toFile = (lvl: number, args: unknown[]) => {
    if (fd === undefined) return;
    try {
      writeSync(fd, formatLine(lvl, args, now()));
    } catch (error) {
      // Stay up on the console, but say once, and loudly, that the file stopped.
      const failed = path;
      close();
      sinks.error(`Writing LOG_FILE ${failed} failed (${(error as Error).message}); logging to the console only from now on.`);
    }
  };
  const at = (lvl: number, write: Write) => (...args: unknown[]) => {
    if (lvl < threshold) return;
    write(...args);
    toFile(lvl, args);
  };

  /** Open LOG_FILE for appending, creating parent directories as upstream does. Throws a readable error. */
  function open(file: string) {
    close();
    try {
      mkdirSync(dirname(file), { recursive: true });
      fd = openSync(file, "a");
      path = file;
    } catch (error) {
      throw new Error(`LOG_FILE ${file} cannot be opened for appending: ${(error as Error).message}`);
    }
  }

  /** Flush and close LOG_FILE. Safe to call more than once. */
  function close() {
    if (fd === undefined) return;
    const handle = fd;
    fd = undefined;
    path = undefined;
    try { fsyncSync(handle); } catch {}
    try { closeSync(handle); } catch {}
  }

  return {
    debug: at(levels.debug, sinks.log),
    info: at(levels.info, sinks.log),
    warn: at(levels.warning, sinks.warn),
    error: at(levels.error, sinks.error),
    isDebug: threshold <= levels.debug,
    openFile: open,
    closeFile: close,
    get file() { return path; },
  };
}

export const log = createLogger(config.logLevel);
