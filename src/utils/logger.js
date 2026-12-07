/**
 * Console logger: the one logger for the whole backend.
 *
 * Writes to stdout/stderr only, never to disk, so the process can run on a
 * read-only filesystem and the host (Render) collects the log stream.
 * Same interface as the old winston logger: info / warn / error / debug.
 *
 * WP-01: this was utils/logger_cf.js, which production (Vercel) already used.
 * The winston logger with File transports was removed because its
 * mkdir('logs') crashed read-only hosts (2026-09-29 incident).
 */

const logger = {
  info: (msg) => console.log(`[INFO]: ${msg}`),
  warn: (msg) => console.warn(`[WARN]: ${msg}`),
  error: (msg) => console.error(`[ERROR]: ${msg}`),
  debug: (msg) => console.debug(`[DEBUG]: ${msg}`),
};

module.exports = logger;
