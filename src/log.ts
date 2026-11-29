import { config } from "./config";

const levels = { debug: 10, info: 20, warning: 30, warn: 30, error: 40, critical: 50 } as Record<string, number>;
const threshold = levels[config.logLevel] ?? levels.info;

const at = (level: number, write: (...args: unknown[]) => void) =>
  (...args: unknown[]) => { if (level >= threshold) write(...args); };

export const log = {
  debug: at(levels.debug, console.log),
  info: at(levels.info, console.log),
  warn: at(levels.warning, console.warn),
  error: at(levels.error, console.error),
  isDebug: threshold <= levels.debug,
};
