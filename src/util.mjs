// Small shared helpers for the launcher.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

/** Where deepfox keeps its instrumented Firefox copy, cloned profiles and logs. */
export function homeDir() {
  if (process.env.DEEPFOX_HOME) {
    return path.resolve(process.env.DEEPFOX_HOME);
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "deepfox");
}

/** An error whose message is written for the person or agent using deepfox. */
export class UserError extends Error {
  constructor(message, data) {
    super(message);
    this.name = "UserError";
    this.data = data;
  }
}

let logSink = line => process.stderr.write(line + "\n");
let verbose = false;

export function configureLog({ sink, verbose: v } = {}) {
  if (sink) {
    logSink = sink;
  }
  if (v !== undefined) {
    verbose = v;
  }
}

export function log(message) {
  logSink(`[deepfox] ${message}`);
}

export function debug(message) {
  if (verbose) {
    logSink(`[deepfox:debug] ${message}`);
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Newline-delimited string framing in O(total bytes), even when one line
 * arrives across many chunks. Keeping completed pieces in an array avoids
 * repeatedly copying a growing buffer (`buffer += chunk` + indexOf).
 */
export class LineBuffer {
  constructor(onLine) {
    this.onLine = onLine;
    this.parts = [];
  }

  push(chunk) {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf("\n", start)) !== -1) {
      const piece = chunk.slice(start, nl);
      let line;
      if (this.parts.length === 0) {
        line = piece;
      } else {
        this.parts.push(piece);
        line = this.parts.join("");
        this.parts.length = 0;
      }
      if (line) {
        this.onLine(line);
      }
      start = nl + 1;
    }
    if (start < chunk.length) {
      this.parts.push(chunk.slice(start));
    }
  }
}

export function parseIni(text) {
  const sections = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) {
      continue;
    }
    const m = /^\[(.+)\]$/.exec(line);
    if (m) {
      current = sections[m[1]] = {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0 && current) {
      current[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return sections;
}

export function dirSize(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else {
        try {
          bytes += fs.statSync(p).size;
          files++;
        } catch {}
      }
    }
  }
  return { bytes, files };
}

export function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export const mb = n => `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;

export function rmrf(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}
