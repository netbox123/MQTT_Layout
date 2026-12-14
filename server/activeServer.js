// Active/standby detection for running two identical servers side by side.
//
// The router's DNS name sites.home.arpa points at the Mac that is the live
// server. Every 30 s we resolve it and compare with this Mac's own IPv4
// addresses. Only the active Mac runs things that act on the house
// (automations, scene triggers, the Victron republisher, LG TV commands).
// The standby Mac still connects, shows live data and records history, so a
// switch is just changing the router's DNS record.
//
// Until the first successful lookup we count as standby: a DNS hiccup at boot
// must not make both Macs act. On a later lookup failure we keep the last state.

import dns from 'dns/promises';
import os from 'os';
import { execFileSync } from 'child_process';

const HOSTNAME = process.env.ACTIVE_SERVER_HOSTNAME || 'sites.home.arpa';
const CHECK_MS = 30000;

let active = null; // null = not known yet
const listeners = new Set();

function ownIps() {
  return new Set(
    Object.values(os.networkInterfaces()).flat()
      .filter(i => i && i.family === 'IPv4' && !i.internal)
      .map(i => i.address),
  );
}

async function check() {
  try {
    const addrs = (await dns.lookup(HOSTNAME, { family: 4, all: true })).map(a => a.address);
    const own = ownIps();
    const now = addrs.some(a => own.has(a));
    if (now === active) return;
    const was = active;
    active = now;
    console.log(`[Standby] ${HOSTNAME} → ${addrs.join(', ')}: this Mac is ${now ? 'ACTIVE' : 'STANDBY'}`);
    for (const cb of listeners) {
      try { cb(now, was); } catch (err) { console.error('[Standby] listener error:', err.message); }
    }
  } catch (err) {
    console.warn(`[Standby] Cannot resolve ${HOSTNAME}: ${err.code || err.message} (keeping ${active === null ? 'standby' : active ? 'active' : 'standby'})`);
  }
}

/** True only when this Mac is known to be the live server. */
export const isActive = () => active === true;

/** Call cb(active, wasActive) on every change, and right away if already known. */
export function onActiveChange(cb) {
  listeners.add(cb);
  if (active !== null) cb(active, null);
}

/** Short, stable name of this Mac (macOS LocalHostName), for unique MQTT client IDs. */
export function machineName() {
  if (process.platform === 'darwin') {
    try { return execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName']).toString().trim(); } catch {}
  }
  return os.hostname().split('.')[0];
}

check();
setInterval(check, CHECK_MS);
