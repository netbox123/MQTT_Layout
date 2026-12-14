// Captures console output into a ring buffer (persisted to server/data/server_log.jsonl
// so the lines from before a restart/crash survive) for the Server Log card.
// Import this first in index.js so it sees every line.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { format } from 'util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_FILE = path.join(__dirname, 'data/server_log.jsonl');
const MAX = 1000;

let entries = [];
let seq = 0;

// Load the previous session's tail and rewrite the file trimmed.
try {
  entries = fs.readFileSync(LOG_FILE, 'utf-8').split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).slice(-MAX);
  seq = entries.at(-1)?.seq ?? 0;
  fs.writeFileSync(LOG_FILE, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
} catch {
  try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); } catch { /* ignore */ }
}

let appendCount = 0;
function add(level, args) {
  const text = format(...args);
  const ts = new Date().toISOString();
  const lines = text.split('\n').filter(l => l.trim());
  const added = lines.map(line => ({ seq: ++seq, ts, level, text: line }));
  entries.push(...added);
  if (entries.length > MAX) entries = entries.slice(-MAX);
  try {
    fs.appendFileSync(LOG_FILE, added.map(e => JSON.stringify(e)).join('\n') + '\n');
    // Keep the file from growing unbounded between restarts
    if ((appendCount += added.length) > MAX) {
      appendCount = 0;
      fs.writeFileSync(LOG_FILE, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    }
  } catch { /* logging must never throw */ }
}

for (const [method, level] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']]) {
  const orig = console[method].bind(console);
  console[method] = (...args) => { orig(...args); add(level, args); };
}

console.log('[Server] ──── started ────');

// Entries with seq > after (all when after is 0/undefined).
export function getLogs(after = 0) {
  const a = Number(after) || 0;
  // After a restart seq continues from the file, but guard against a reset anyway.
  if (a > seq) return { seq, entries };
  return { seq, entries: entries.filter(e => e.seq > a) };
}
