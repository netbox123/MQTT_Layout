import 'dotenv/config';
import { getLogs } from './logBuffer.js'; // first: captures all console output
import express from 'express';
import https from 'https';
import { createServer } from 'http';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { loadAllPageConfigs } from './configLoader.js';
import mqtt from 'mqtt';
import { createMqttClient, loadMqttConfig, saveMqttConfig } from './mqttClient.js';
import { record as recordHistory, query as queryHistory } from './historyStore.js';
import { createWsServer } from './wsServer.js';
import net from 'net';
import { handleCameraStream, handleCameraSnapshot } from './cameraProxy.js';
import recipeRoutes from './recipeRoutes.js';
import iptvRoutes from './iptvRoutes.js';
import towRoutes from './towRoutes.js';
import { startLgtvBridge, loadLgtvDevices } from './lgtvBridge.js';
import { createAutomationEngine } from './automationEngine.js';
import { isActive, onActiveChange, machineName } from './activeServer.js';

// Kill any ffmpeg processes left over from a previous server session
try {
  execSync('pkill -x ffmpeg', { stdio: 'ignore' });
  console.log('[Camera] Cleaned up stale ffmpeg processes');
} catch { /* none running — ignore */ }

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
const httpServer = createServer(app);

// ── Guest access (internet, no login) ────────────────────────────────────
// Caddy adds "X-Guest: 1" to requests from the internet that have no dashboard login
// (it strips any X-Guest the client sends itself). Guests may only VIEW the public pages:
// no changes, no MQTT publishing, no Victron tunnel, only the cameras/topics on those pages.
const PUBLIC_PAGES = ['/eva'];
const isGuest = (req) => req.headers['x-guest'] === '1';
const publicPageConfigs = () => (pageConfigs ?? []).filter((p) => PUBLIC_PAGES.includes(p.path));
function collectValues(obj, keys, out = new Set()) {
  if (Array.isArray(obj)) obj.forEach((v) => collectValues(v, keys, out));
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (keys.includes(k) && typeof v === 'string' && v) out.add(v);
      else collectValues(v, keys, out);
    }
  }
  return out;
}
const guestTopics = () => collectValues(publicPageConfigs(), ['mqtt_topic', 'topic', 'state_topic', 'value_topic']);
const guestCameraUrls = () => collectValues(publicPageConfigs(), ['stream_url', 'snapshot_url', 'url']);
const GUEST_API = new Set(['/api/weather', '/api/camera/snapshot', '/api/camera/stream']);

app.use((req, res, next) => {
  if (!isGuest(req)) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(403).json({ error: 'read-only' });
  if (req.path === '/api/pages') return res.json(publicPageConfigs());
  if (req.path === '/api/notifications') return res.json([]);
  if (req.path.startsWith('/api/camera/') && !guestCameraUrls().has(String(req.query.url ?? ''))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (req.path.startsWith('/api/') && !GUEST_API.has(req.path)) return res.status(403).json({ error: 'forbidden' });
  next();
});

// Scan sound directories at startup
const soundsRoot = path.join(__dirname, '../sounds');
function scanSounds(subdir) {
  try {
    return fs.readdirSync(path.join(soundsRoot, subdir))
      .filter(f => /\.(mp3|wav|ogg)$/i.test(f))
      .sort();
  } catch { return []; }
}
const soundCatalog = {
  alert_sounds:  scanSounds('alert_sounds'),
  speech_sounds: scanSounds('speech_sounds'),
};
console.log(`[Sounds] alert: ${soundCatalog.alert_sounds.length}, speech: ${soundCatalog.speech_sounds.length}`);

// Load all page configs at startup
let pageConfigs;
try {
  pageConfigs = loadAllPageConfigs();
  console.log(`[Config] Loaded ${pageConfigs.length} page(s): ${pageConfigs.map(p => p.name).join(', ')}`);
} catch (err) {
  console.error('[Config] Failed to load configs:', err.message);
  process.exit(1);
}

// Sound catalog endpoint
app.get('/api/sounds', (_req, res) => res.json(soundCatalog));

// Serve sound files as static assets
app.use('/sounds', express.static(soundsRoot));

// Image proxy — lets the frontend load cross-origin images via same-origin (required for canvas)
app.get('/api/imageproxy', async (req, res) => {
  const { url } = req.query;
  if (!url || !url.startsWith('http')) return res.status(400).end();
  try {
    const upstream = await fetch(url);
    if (!upstream.ok) return res.status(upstream.status).end();
    res.set('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    res.status(502).end();
  }
});

// Album art for the playing song (radio streams): iTunes Search API, then Deezer — free, no key.
// (Replaces Last.fm, whose API became Pro-only in 2026.) Only accepts a hit whose artist matches;
// some streams send "Title - Artist", so the artist may be in either field.
const artCache = new Map();
app.get('/api/art', async (req, res) => {
  const artist = String(req.query.artist ?? '').trim(), track = String(req.query.track ?? '').trim();
  if (!artist || !track) return res.status(400).end();
  const key = `${artist}\u0000${track}`.toLowerCase();
  if (artCache.has(key)) return res.json({ url: artCache.get(key) });
  const norm = (v) => String(v ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
  const wants = [norm(artist), norm(track)].filter(Boolean);
  const same = (a) => { const n = norm(a); return !!n && wants.some((w) => n.includes(w) || w.includes(n)); };
  const term = encodeURIComponent(`${artist} ${track}`);
  let url = null;
  try {
    const d = await (await fetch(`https://itunes.apple.com/search?entity=song&limit=10&term=${term}`)).json();
    const hit = (d.results ?? []).find((r) => r.artworkUrl100 && same(r.artistName));
    if (hit) url = hit.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.');
  } catch { /* try Deezer */ }
  if (!url) {
    try {
      const d = await (await fetch(`https://api.deezer.com/search?limit=10&q=${term}`)).json();
      const hit = (d.data ?? []).find((r) => r.album?.cover_big && same(r.artist?.name));
      if (hit) url = hit.album.cover_big;
    } catch { /* none */ }
  }
  if (artCache.size > 300) artCache.clear();
  artCache.set(key, url);
  res.json({ url });
});

// REST endpoint — frontend fetches this once to build its router and sidebar
app.get('/api/pages', (req, res) => {
  res.json(pageConfigs);
});

// Create a new page config file
app.post('/api/pages', (req, res) => {
  const { name, icon, grid_spacing, card_height, card_width, order } = req.body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  const trimmed = name.trim();
  const slug = trimmed.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const pagePath = `/${slug}`;
  const filename = `${slug}.json`;
  const filePath = path.join(__dirname, '../config/pages', filename);

  if (fs.existsSync(filePath)) {
    return res.status(409).json({ error: `Page "${filename}" already exists` });
  }

  const config = { name: trimmed, path: pagePath, cards: [] };
  if (icon) config.icon = icon;
  if (grid_spacing !== undefined) { const gs = parseInt(grid_spacing); config.grid_spacing = Math.max(0, isNaN(gs) ? 16 : gs); }
  if (card_height !== undefined) config.card_height = Math.max(40, parseInt(card_height) || 120);
  if (card_width !== undefined) config.card_width = Math.max(40, parseInt(card_width) || 150);
  if (order !== undefined) config.order = parseInt(order) || 0;
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
  console.log(`[Config] Created new page: ${filename}`);
  res.status(201).json(config);
});

// Rename a page / update page settings
app.patch('/api/pages/:slug', (req, res) => {
  const { name, icon, grid_spacing, card_height, card_width, order, mobile } = req.body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  const oldFilename = `${req.params.slug}.json`;
  const oldFilePath = path.join(__dirname, '../config/pages', oldFilename);
  if (!fs.existsSync(oldFilePath)) {
    return res.status(404).json({ error: 'Page not found' });
  }
  const config = JSON.parse(fs.readFileSync(oldFilePath, 'utf-8'));
  config.name = name.trim();
  config.icon = typeof icon === 'string' ? icon.trim() : '';
  if (grid_spacing !== undefined) {
    const gs = parseInt(grid_spacing); config.grid_spacing = Math.max(0, isNaN(gs) ? 16 : gs);
  }
  if (card_height !== undefined) {
    config.card_height = Math.max(40, parseInt(card_height) || 120);
  }
  if (card_width !== undefined) {
    config.card_width = Math.max(40, parseInt(card_width) || 150);
  }
  if (order !== undefined) {
    config.order = parseInt(order) || 0;
  }
  if (mobile !== undefined) {
    config.mobile = Boolean(mobile);
  }

  const newSlug = config.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const newFilename = `${newSlug}.json`;
  const newFilePath = path.join(__dirname, '../config/pages', newFilename);
  config.path = `/${newSlug}`;

  if (newFilePath !== oldFilePath && fs.existsSync(newFilePath)) {
    return res.status(409).json({ error: `A page with slug "${newSlug}" already exists` });
  }

  fs.writeFileSync(newFilePath, JSON.stringify(config, null, 2));
  if (newFilePath !== oldFilePath) {
    fs.unlinkSync(oldFilePath);
    console.log(`[Config] Renamed page ${oldFilename} → ${newFilename}`);
  } else {
    console.log(`[Config] Updated page ${newFilename}`);
  }

  const idx = pageConfigs.findIndex(p => p.path === `/${req.params.slug}`);
  if (idx !== -1) pageConfigs[idx] = config;

  res.json(config);
});

// Delete a page config file
app.delete('/api/pages/:slug', (req, res) => {
  const filename = `${req.params.slug}.json`;
  const filePath = path.join(__dirname, '../config/pages', filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Page not found' });
  }
  fs.unlinkSync(filePath);
  console.log(`[Config] Deleted page: ${filename}`);
  res.status(204).end();
});

// Update a specific card in a page config
app.put('/api/pages/:slug/cards/:index', (req, res) => {
  const filename = `${req.params.slug}.json`;
  const filePath = path.join(__dirname, '../config/pages', filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Page not found' });
  }
  const config = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  const index = parseInt(req.params.index);
  if (isNaN(index) || index < 0 || index >= config.cards.length) {
    return res.status(400).json({ error: 'Invalid card index' });
  }
  config.cards[index] = req.body;
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
  console.log(`[Config] Updated card ${index} in ${filename}`);
  res.json(config.cards[index]);
});

// Add a new card to a page config
app.post('/api/pages/:slug/cards', (req, res) => {
  const filename = `${req.params.slug}.json`;
  const filePath = path.join(__dirname, '../config/pages', filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Page not found' });
  }
  const config = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  config.cards.push(req.body);
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
  console.log(`[Config] Added card to ${filename}`);
  res.status(201).json(req.body);
});

// Delete a specific card from a page config
app.delete('/api/pages/:slug/cards/:index', (req, res) => {
  const filename = `${req.params.slug}.json`;
  const filePath = path.join(__dirname, '../config/pages', filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Page not found' });
  }
  const config = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  const index = parseInt(req.params.index);
  if (isNaN(index) || index < 0 || index >= config.cards.length) {
    return res.status(400).json({ error: 'Invalid card index' });
  }
  config.cards.splice(index, 1);
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
  console.log(`[Config] Deleted card ${index} from ${filename}`);
  res.status(204).end();
});

// MQTT config endpoints
app.get('/api/mqtt', (req, res) => {
  res.json(loadMqttConfig());
});

app.patch('/api/mqtt', (req, res) => {
  const allowed = ['broker_url', 'client_id', 'username', 'password', 'reconnect_period_ms', 'connect_timeout_ms', 'clean_session'];
  const current = loadMqttConfig();
  for (const key of allowed) {
    if (req.body[key] !== undefined) current[key] = req.body[key];
  }
  saveMqttConfig(current);
  mqttClient.reconfigure(current);
  console.log('[Config] MQTT settings updated');
  res.json(current);
});

app.post('/api/mqtt/publish', (req, res) => {
  const { topic, payload } = req.body;
  if (!topic) return res.status(400).json({ error: 'topic required' });
  mqttClient.publish(topic, payload ?? '');
  res.json({ ok: true });
});

// Weather proxy — met.no requires User-Agent header; cache 10 minutes
const weatherCache = new Map();

app.get('/api/weather', async (req, res) => {
  const { lat, lon } = req.query;
  if (!lat || !lon) return res.status(400).json({ error: 'lat and lon required' });
  const key = `${lat},${lon}`;
  const cached = weatherCache.get(key);
  if (cached && Date.now() < cached.expires) return res.json(cached.data);
  try {
    const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lon}`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'MQTT-Layout/1.0 (home dashboard)' },
    });
    if (!r.ok) return res.status(r.status).json({ error: `met.no returned ${r.status}` });
    const data = await r.json();
    weatherCache.set(key, { data, expires: Date.now() + 10 * 60 * 1000 });
    res.json(data);
  } catch (err) {
    console.error('[Weather] Fetch failed:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// Camera MJPEG proxy — transcodes RTSP/RTSPS to MJPEG via ffmpeg
app.get('/api/camera/stream', handleCameraStream);
app.get('/api/camera/snapshot', handleCameraSnapshot);
app.use('/api/recipes', recipeRoutes);
app.use('/api/iptv', iptvRoutes);
app.use('/api/tows', towRoutes);

// WLED devices JSON — read/write
const wledDevicesPath = path.join(__dirname, '../config/wled_devices.json');
function loadWledDevices() {
  try { return JSON.parse(fs.readFileSync(wledDevicesPath, 'utf-8')); } catch { return []; }
}
app.get('/api/wled-devices', (req, res) => res.json(loadWledDevices()));

// WLED effect list — fetched once from the first reachable device, then cached.
// fxdata is parsed by splitting on '","' because WLED's JSON there isn't always valid.
let wledEffectsCache = null;
app.get('/api/wled-effects', async (req, res) => {
  if (wledEffectsCache) return res.json(wledEffectsCache);
  for (const d of loadWledDevices()) {
    if (!d.ip) continue;
    try {
      const opts = { signal: AbortSignal.timeout(3000) };
      const names = await (await fetch(`http://${d.ip}/json/eff`, opts)).json();
      const raw = (await (await fetch(`http://${d.ip}/json/fxdata`, opts)).text()).trim();
      const fxdata = raw.slice(2, -2).split('","');
      wledEffectsCache = names
        .map((name, id) => {
          const flags = (fxdata[id] ?? '').split(';')[3] ?? '';
          return { id, name, audio: /[vf]/.test(flags) };
        })
        .filter(e => e.name && e.name !== 'RSVD' && e.name !== '-');
      return res.json(wledEffectsCache);
    } catch { /* try next device */ }
  }
  res.status(502).json({ error: 'No WLED device reachable' });
});
app.patch('/api/wled-devices', (req, res) => {
  try {
    fs.writeFileSync(wledDevicesPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// IR Devices — read/write
const irDevicesPath = path.join(__dirname, '../config/ir_devices.json');
function loadIrDevices() {
  try { return JSON.parse(fs.readFileSync(irDevicesPath, 'utf-8')); } catch { return []; }
}
app.get('/api/ir-devices', (req, res) => res.json(loadIrDevices()));

// Apple TV devices
const appleTvPath = path.join(__dirname, '../config/appletv.json');
app.get('/api/appletv-devices', (_req, res) => {
  try {
    const cfg = JSON.parse(fs.readFileSync(appleTvPath, 'utf-8'));
    res.json((cfg.devices ?? []).map(({ id, name }) => ({ id, name })));
  } catch { res.json([]); }
});

// Remotes config
const remotesPath     = path.join(__dirname, '../config/remotes.json');
const remotesDir      = path.join(__dirname, '../config/remotes');
app.get('/api/remotes', (_req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(remotesPath, 'utf-8'))); } catch { res.json([]); }
});
app.get('/api/remotes/:type', (req, res) => {
  const file = path.join(remotesDir, `${req.params.type}.json`);
  try { res.json(JSON.parse(fs.readFileSync(file, 'utf-8'))); } catch { res.status(404).json({ error: 'Not found' }); }
});

// All receivers across all pages (aggregated)
app.get('/api/all-receivers', (_req, res) => {
  const pagesDir = path.join(__dirname, '../config/pages');
  const receivers = [];
  try {
    for (const file of fs.readdirSync(pagesDir).filter(f => f.endsWith('.json'))) {
      const page = JSON.parse(fs.readFileSync(path.join(pagesDir, file), 'utf-8'));
      for (const card of page.cards ?? []) {
        if (card.type === 'irreceiver') {
          for (const r of card.receivers ?? []) {
            if (!receivers.find(x => x.id === r.id)) receivers.push(r);
          }
        }
      }
    }
  } catch { /* ignore */ }
  res.json(receivers);
});
app.patch('/api/ir-devices', (req, res) => {
  try {
    fs.writeFileSync(irDevicesPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// IR Receivers — read/write (keyed by config_key)
const irReceiversPath = path.join(__dirname, '../config/ir_receivers.json');
function loadIrReceivers() {
  try { return JSON.parse(fs.readFileSync(irReceiversPath, 'utf-8')); } catch { return {}; }
}
app.get('/api/ir-receivers/:key', (req, res) => {
  const all = loadIrReceivers();
  res.json(all[req.params.key] ?? []);
});
app.patch('/api/ir-receivers/:key', (req, res) => {
  try {
    const all = loadIrReceivers();
    all[req.params.key] = req.body;
    fs.writeFileSync(irReceiversPath, JSON.stringify(all, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Scenes JSON — read/write
const scenesPath = path.join(__dirname, '../config/scenes.json');
function loadScenes() {
  try { return JSON.parse(fs.readFileSync(scenesPath, 'utf-8')); } catch { return []; }
}
app.get('/api/scenes', (req, res) => res.json(loadScenes()));
app.get('/api/scenes/state', (_req, res) => res.json({
  type: 'scene-state',
  activeSceneId: activeSceneState?.scene?.id ?? null,
  activeStartTime: activeSceneState?.startTime ?? null,
  activeTotalDuration: activeSceneState ? totalSceneDuration(activeSceneState.scene) : null,
  pausedSceneId: pausedSceneState?.scene?.id ?? null,
  pausedElapsed: pausedSceneState?.elapsed ?? 0,
}));
app.patch('/api/scenes', (req, res) => {
  try {
    fs.writeFileSync(scenesPath, JSON.stringify(req.body, null, 2));
    const topics = sceneTriggerTopics();
    if (topics.length) mqttClient?.subscribeTopics(topics);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Switch cards — scan all pages, used by the Scenes card's entity picker
function collectSwitchCards(cards, pageName, out, seen) {
  for (const card of (cards ?? [])) {
    if (card.type === 'switch' && card.mqtt_topic) {
      if (!seen.has(card.mqtt_topic)) {
        seen.add(card.mqtt_topic);
        out.push({
          name: card.title ?? card.mqtt_topic,
          page: pageName,
          command_topic: card.command_topic ?? card.mqtt_topic.replace(/\/state$/, '/set'),
        });
      }
    }
    // recurse into grid / entities items
    if (card.items?.length) collectSwitchCards(card.items, pageName, out, seen);
  }
}
app.get('/api/ha-entities', (req, res) => {
  const configs = loadAllPageConfigs();
  const out = [];
  const seen = new Set();
  for (const page of configs) collectSwitchCards(page.cards, page.name, out, seen);
  res.json(out);
});

// GIGA boot config JSON — read/write (ESP32 mainboard boot-time cmd fields, prepared ahead of
// the GIGA hardware/firmware existing; see Paraglider-tow-winch docs/software.md)
const gigaConfigPath = path.join(__dirname, '../config/giga_boot_config.json');
app.get('/api/giga-config', (_req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(gigaConfigPath, 'utf-8'))); }
  catch { res.json({}); }
});
app.patch('/api/giga-config', (req, res) => {
  try {
    fs.writeFileSync(gigaConfigPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GIGA connection (locked/static IP) + sync — dashboard talks directly to the GIGA over the
// home network once it exists. The GIGA side of this contract isn't written yet (firmware not
// started), but is defined here ahead of time: GET /api/ping (plain reachability check),
// GET /api/config (same shape as giga_boot_config.json above), GET /api/tows (array of tow
// records, each shaped like the ones this dashboard already stores under config/tows/*.json,
// `id` in ddmmyyyyhhmm format), and PATCH /api/config to accept a pushed config.
const gigaConnectionPath = path.join(__dirname, '../config/giga_connection.json');
function loadGigaConnection() {
  try { return JSON.parse(fs.readFileSync(gigaConnectionPath, 'utf-8')); } catch { return { ip: '' }; }
}
app.get('/api/giga-connection', (_req, res) => res.json(loadGigaConnection()));
app.patch('/api/giga-connection', (req, res) => {
  try {
    fs.writeFileSync(gigaConnectionPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

async function fetchGiga(urlPath, options = {}, timeoutMs = 3000) {
  const { ip } = loadGigaConnection();
  if (!ip) throw new Error('No GIGA IP configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`http://${ip}${urlPath}`, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

app.get('/api/giga-sync/status', async (_req, res) => {
  try {
    const r = await fetchGiga('/api/ping', {}, 2000);
    res.json({ reachable: r.ok });
  } catch {
    res.json({ reachable: false });
  }
});

app.post('/api/giga-sync/pull', async (_req, res) => {
  try {
    let configUpdated = false;
    const configRes = await fetchGiga('/api/config');
    if (configRes.ok) {
      fs.writeFileSync(gigaConfigPath, JSON.stringify(await configRes.json(), null, 2));
      configUpdated = true;
    }
    let towsImported = 0, towsSkipped = 0;
    const towsRes = await fetchGiga('/api/tows');
    if (towsRes.ok) {
      const towsDir = path.join(__dirname, '../config/tows');
      fs.mkdirSync(towsDir, { recursive: true });
      for (const tow of await towsRes.json()) {
        if (!tow.id) continue;
        const file = path.join(towsDir, `${tow.id}.json`);
        if (fs.existsSync(file)) { towsSkipped++; continue; }
        fs.writeFileSync(file, JSON.stringify(tow, null, 2));
        towsImported++;
      }
    }
    res.json({ ok: true, configUpdated, towsImported, towsSkipped });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach GIGA: ' + err.message });
  }
});

app.post('/api/giga-sync/push', async (_req, res) => {
  try {
    const config = JSON.parse(fs.readFileSync(gigaConfigPath, 'utf-8'));
    const r = await fetchGiga('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    if (!r.ok) throw new Error(`GIGA responded ${r.status}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: 'Could not reach GIGA: ' + err.message });
  }
});

// Themes JSON — read/write
const themesPath = path.join(__dirname, '../config/themes.json');
app.get('/api/themes', (_req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(themesPath, 'utf-8'))); }
  catch { res.json([]); }
});
app.patch('/api/themes', (req, res) => {
  try {
    fs.writeFileSync(themesPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// URLs JSON — read/write
const urlsPath = path.join(__dirname, '../config/urls.json');
app.get('/api/urls', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(urlsPath, 'utf-8'));
    res.json(data);
  } catch {
    res.json([]);
  }
});
app.patch('/api/urls', (req, res) => {
  try {
    fs.writeFileSync(urlsPath, JSON.stringify(req.body, null, 2));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// WiiM / LinkPlay proxy — avoids CORS; uses HTTPS with self-signed cert
const wiimAgent = new https.Agent({ rejectUnauthorized: false });
app.get('/api/wiim/proxy', (req, res) => {
  const { ip, cmd } = req.query;
  if (!ip || !cmd) return res.status(400).json({ error: 'Missing ip or cmd' });
  const request = https.request(
    `https://${ip}/httpapi.asp?command=${cmd}`,
    { agent: wiimAgent },
    (upstream) => {
      let body = '';
      upstream.on('data', chunk => { body += chunk; });
      upstream.on('end', () => {
        try { res.json(JSON.parse(body)); } catch { res.send(body); }
      });
    }
  );
  request.on('error', e => res.status(503).json({ error: e.message }));
  request.end();
});

// Serve compiled frontend in production
const distPath = path.join(__dirname, '../frontend/dist');

// Serve WASM binary — gzip for Chrome (fast), raw for Safari (Safari misreads gzip stream size)
app.get('/guiv2/venus-gui-v2.wasm', (req, res) => {
  res.set('Content-Type', 'application/wasm');
  const ua = req.headers['user-agent'] || '';
  const isSafari = ua.includes('Safari') && !ua.includes('Chrome');
  if (isSafari) {
    res.sendFile(path.join(distPath, 'guiv2/venus-gui-v2.wasm'));
  } else {
    res.set('Content-Encoding', 'gzip');
    res.sendFile(path.join(distPath, 'guiv2/venus-gui-v2.wasm.gz'));
  }
});

app.use(express.static(distPath));

// SPA fallback — all non-API routes return index.html
app.get(/^(?!\/api).*/, (req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

// Create WebSocket server (noServer mode — upgrade routing handled below)
const wsServer = createWsServer({ guestTopics });

// ── Notification events persistence ───────────────────────────────────────
const EVENTS_FILE = path.join(__dirname, '../config/notification_events.json');
function loadEvents() { try { return JSON.parse(fs.readFileSync(EVENTS_FILE, 'utf-8')); } catch { return []; } }
function saveEvents(e) { fs.writeFileSync(EVENTS_FILE, JSON.stringify(e, null, 2)); }
let notifEvents = loadEvents();
console.log(`[Events] Loaded ${notifEvents.length} notification event(s)`);

app.get('/api/notification_events', (_req, res) => res.json(notifEvents));

app.post('/api/notification_events', (req, res) => {
  const { title = '', mqtt_topic = '', condition = '>', value = '' } = req.body ?? {};
  const event = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title, mqtt_topic, condition, value };
  notifEvents = [...notifEvents, event];
  saveEvents(notifEvents);
  // subscribe to the new topic
  if (mqtt_topic) mqttClient?.subscribeTopics([mqtt_topic]);
  res.status(201).json(event);
});

app.put('/api/notification_events/:id', (req, res) => {
  const idx = notifEvents.findIndex(e => e.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  notifEvents[idx] = { ...notifEvents[idx], ...req.body, id: req.params.id };
  saveEvents(notifEvents);
  if (notifEvents[idx].mqtt_topic) mqttClient?.subscribeTopics([notifEvents[idx].mqtt_topic]);
  res.json(notifEvents[idx]);
});

app.delete('/api/notification_events/:id', (req, res) => {
  notifEvents = notifEvents.filter(e => e.id !== req.params.id);
  saveEvents(notifEvents);
  res.status(204).end();
});

// ── Notification log persistence ──────────────────────────────────────────
const NOTIF_LOG_FILE = path.join(__dirname, '../config/notifications.json');
const MAX_NOTIF_LOG  = 500;

function loadNotifLog() {
  try { return JSON.parse(fs.readFileSync(NOTIF_LOG_FILE, 'utf-8')); } catch { return []; }
}
function saveNotifLog(log) {
  fs.writeFileSync(NOTIF_LOG_FILE, JSON.stringify(log, null, 2));
}

let notifLog = loadNotifLog();
console.log(`[Notifications] Loaded ${notifLog.length} log entries`);

app.get('/api/notifications', (_req, res) => res.json(notifLog));

// Push a notification to all connected dashboard clients
app.post('/api/notifications', (req, res) => {
  const { title = '', message = '', level = 'info', sound1 = '', sound2 = '', icon = '' } = req.body ?? {};
  if (!title && !message) return res.status(400).json({ error: 'title or message required' });
  const notification = {
    type: 'notification',
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title,
    message,
    level,
    icon,
    sound1,
    sound2,
    timestamp: Date.now(),
  };
  // Persist: prepend, cap, save
  notifLog = [notification, ...notifLog].slice(0, MAX_NOTIF_LOG);
  saveNotifLog(notifLog);
  wsServer.broadcast(notification);
  res.json({ ok: true, notification });
});

const VICTRON_HOSTS = {
  '/victron1-mqtt': { host: '192.168.0.10', port: 9001 },
  '/victron2-mqtt': { host: '192.168.0.60', port: 9001 },
};

function victronTcpTunnel(req, socket, head, host, port) {
  const upstream = net.connect(port, host);

  socket.on('error', () => upstream.destroy());
  upstream.on('error', (err) => {
    console.error(`[Victron] TCP error (${host}:${port}):`, err.message);
    socket.destroy();
  });
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());

  upstream.on('connect', () => {
    // Forward the HTTP upgrade request to the Victron device, rewriting path to /
    const lines = [`GET / HTTP/1.1`, `Host: ${host}:${port}`];
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() !== 'host') lines.push(`${k}: ${v}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length > 0) upstream.write(head);

    // Wait for the 101 response from the Victron device
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      upstream.removeListener('data', onData);
      // Forward the 101 response to the browser
      socket.write(buf.subarray(0, end + 4));
      // Forward any data that arrived after the headers
      const leftover = buf.subarray(end + 4);
      if (leftover.length > 0) socket.write(leftover);
      // Raw pipe in both directions
      socket.pipe(upstream);
      upstream.pipe(socket);
      console.log(`[Victron] tunnel active: ${host}:${port}`);
    };
    upstream.on('data', onData);
  });
}

httpServer.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  // Guests (internet, no login) only get the read-only /ws feed — never the Victron tunnel
  if (isGuest(req) && pathname !== '/ws') { socket.destroy(); return; }

  if (pathname === '/ws') {
    wsServer.handleUpgrade(req, socket, head, (ws) => {
      wsServer.emit('connection', ws, req);
    });
  } else if (VICTRON_HOSTS[pathname]) {
    const { host, port } = VICTRON_HOSTS[pathname];
    victronTcpTunnel(req, socket, head, host, port);
  } else {
    socket.destroy();
  }
});

// ── Server-side scene executor ────────────────────────────────────────────
const wledLastColor = {};     // { [deviceId]: { r, g, b, w } }
let activeSceneState = null;  // { scene, timers, startTime } or null
let pausedSceneState = null;  // { scene, elapsed } or null

function totalSceneDuration(scene) {
  return (scene.items ?? []).reduce((sum, item) => sum + (item.duration ?? 0), 0);
}

function broadcastSceneState() {
  const payload = {
    type: 'scene-state',
    activeSceneId: activeSceneState?.scene?.id ?? null,
    activeStartTime: activeSceneState?.startTime ?? null,
    activeTotalDuration: activeSceneState ? totalSceneDuration(activeSceneState.scene) : null,
    pausedSceneId: pausedSceneState?.scene?.id ?? null,
    pausedElapsed: pausedSceneState?.elapsed ?? 0,
  };
  console.log(`[Scenes] State broadcast: active=${payload.activeSceneId} paused=${payload.pausedSceneId} pausedElapsed=${payload.pausedElapsed}`);
  wsServer.broadcast(payload);
}

// Runs a scene immediately with no queue logic — sets activeSceneState
// fromElapsed: seconds already elapsed (for resuming a paused scene mid-way)
function runScene(scene, fromElapsed = 0) {
  const devices = scene.devices ?? [];
  const timers = [];
  let offset = 0;

  for (const item of (scene.items ?? [])) {
    const itemEnd = offset + (item.duration ?? 0);

    if (itemEnd <= fromElapsed) {
      // Item already completed before the resume point — skip it
      offset += item.duration ?? 0;
      continue;
    }

    const delay = Math.max(0, Math.round((offset - fromElapsed) * 1000));

    if (item.type === 'dimmer') {
      const r = item.r ?? 255, g = item.g ?? 255, b = item.b ?? 255, w = item.w ?? 0;
      const payload = JSON.stringify({ on: true, bri: 255, transition: 0, seg: [{ col: [[r, g, b, w]] }] });
      timers.push(setTimeout(() => {
        for (const id of devices) {
          mqttClient.publish(`wled/${id}/api`, payload);
          wledLastColor[id] = { r, g, b, w };
        }
      }, delay));
    } else if (item.type === 'fade') {
      const r2 = item.r2 ?? 0, g2 = item.g2 ?? 0, b2 = item.b2 ?? 0, w2 = item.w2 ?? 0;
      const steps = Math.max(1, Math.round(item.duration ?? 1));
      timers.push(setTimeout(() => {
        const startColors = {};
        for (const id of devices) startColors[id] = { ...(wledLastColor[id] ?? { r: 0, g: 0, b: 0, w: 0 }) };
        for (let step = 0; step <= steps; step++) {
          const t = step / steps;
          timers.push(setTimeout(() => {
            for (const id of devices) {
              const sc = startColors[id];
              const r = Math.round(sc.r + (r2 - sc.r) * t);
              const g = Math.round(sc.g + (g2 - sc.g) * t);
              const b = Math.round(sc.b + (b2 - sc.b) * t);
              const w = Math.round(sc.w + (w2 - sc.w) * t);
              mqttClient.publish(`wled/${id}/api`, JSON.stringify({ on: true, bri: 255, transition: 9, seg: [{ col: [[r, g, b, w]] }] }));
              if (step === steps) wledLastColor[id] = { r: r2, g: g2, b: b2, w: w2 };
            }
          }, step * 1000));
        }
      }, delay));
    } else if (item.type === 'ha_light') {
      const lights = [...(item.lights ?? [])];
      timers.push(setTimeout(() => {
        for (const light of lights) {
          const cmdTopic = light.command_topic?.trim();
          if (!cmdTopic) continue;
          const payload = cmdTopic.includes('/light/')
            ? JSON.stringify({ state: light.state })
            : light.state;
          mqttClient.publish(cmdTopic, payload);
        }
      }, delay));
    } else if (item.type === 'random') {
      const speed = Math.max(1, item.speed ?? 4);
      const randomAmt = item.random ?? 20;
      const totalDur = item.duration ?? 60;
      const numSegs = Math.max(1, Math.round(totalDur / speed));
      const stepsPerSeg = Math.max(1, Math.round(speed));
      const randCh = (base, enabled) =>
        enabled ? Math.max(0, Math.min(255, Math.round((base ?? 0) + (Math.random() * 2 - 1) * randomAmt))) : (base ?? 0);
      // Build waypoints: base color → random targets, one per speed interval
      const waypoints = [
        { r: item.r ?? 0, g: item.g ?? 0, b: item.b ?? 0, w: item.w ?? 0 },
        ...Array.from({ length: numSegs }, () => ({
          r: randCh(item.r, item.r_enabled),
          g: randCh(item.g, item.g_enabled),
          b: randCh(item.b, item.b_enabled),
          w: randCh(item.w, item.w_enabled),
        })),
      ];
      // Same approach as fade: interpolate 1 step per second with transition:9 (900ms)
      for (let seg = 0; seg < numSegs; seg++) {
        const from = waypoints[seg];
        const to = waypoints[seg + 1];
        for (let step = 0; step < stepsPerSeg; step++) {
          const t = step / stepsPerSeg;
          const r = Math.round(from.r + (to.r - from.r) * t);
          const g = Math.round(from.g + (to.g - from.g) * t);
          const b = Math.round(from.b + (to.b - from.b) * t);
          const w = Math.round(from.w + (to.w - from.w) * t);
          const payload = JSON.stringify({ on: true, bri: 255, transition: 9, seg: [{ col: [[r, g, b, w]] }] });
          timers.push(setTimeout(() => {
            for (const id of devices) {
              mqttClient.publish(`wled/${id}/api`, payload);
              wledLastColor[id] = { r, g, b, w };
            }
          }, delay + (seg * stepsPerSeg + step) * 1000));
        }
      }
      // Final waypoint color
      const last = waypoints[numSegs];
      timers.push(setTimeout(() => {
        const payload = JSON.stringify({ on: true, bri: 255, transition: 9, seg: [{ col: [[last.r, last.g, last.b, last.w]] }] });
        for (const id of devices) {
          mqttClient.publish(`wled/${id}/api`, payload);
          wledLastColor[id] = { r: last.r, g: last.g, b: last.b, w: last.w };
        }
      }, delay + numSegs * stepsPerSeg * 1000));
    }

    offset += item.duration ?? 0;
  }

  // Completion: auto-resume paused scene if any
  // When resuming mid-item, delay is clamped to 0 but the item runs its full duration,
  // so compute actual last-timer time rather than simply subtracting fromElapsed.
  let actualLastMs = 0;
  let calcOff = 0;
  for (const item of (scene.items ?? [])) {
    const iEnd = calcOff + (item.duration ?? 0);
    if (iEnd > fromElapsed) {
      const d = Math.max(0, Math.round((calcOff - fromElapsed) * 1000));
      actualLastMs = Math.max(actualLastMs, d + Math.round((item.duration ?? 0) * 1000));
    }
    calcOff = iEnd;
  }
  const remainingMs = Math.max(0, actualLastMs);
  timers.push(setTimeout(() => {
    activeSceneState = null;
    if (pausedSceneState) {
      const toResume = pausedSceneState.scene;
      const resumeElapsed = pausedSceneState.elapsed ?? 0;
      const resumeColors = pausedSceneState.colors ?? {};
      pausedSceneState = null;
      // Restore dimmer colors to what they were when the scene was paused
      for (const [id, color] of Object.entries(resumeColors)) {
        const { r, g, b, w } = color;
        mqttClient.publish(`wled/${id}/api`, JSON.stringify({ on: true, bri: 255, transition: 0, seg: [{ col: [[r, g, b, w]] }] }));
        wledLastColor[id] = { r, g, b, w };
      }
      runScene(toResume, resumeElapsed);
      console.log(`[Scenes] Resumed "${toResume.name}" from ${resumeElapsed.toFixed(1)}s`);
    } else {
      broadcastSceneState();  // broadcast idle state
    }
  }, remainingMs));

  // startTime set backwards so (Date.now() - startTime) == fromElapsed on the client
  activeSceneState = { scene, timers, startTime: Date.now() - Math.round(fromElapsed * 1000) };
  broadcastSceneState();
  console.log(`[Scenes] Running "${scene.name}" from ${fromElapsed.toFixed(1)}s (${(scene.items ?? []).length} items, ${offset}s total)`);
}

// Trigger with queue: play → pause+play → deny
function triggerScene(scene) {
  if (activeSceneState) {
    if (pausedSceneState) {
      console.log(`[Scenes] Denied "${scene.name}" — queue full`);
      return false;
    }
    for (const t of activeSceneState.timers) clearTimeout(t);
    const pausing = activeSceneState.scene;
    const pausedElapsed = (Date.now() - activeSceneState.startTime) / 1000;
    const pausedColors = {};
    for (const id of (pausing.devices ?? [])) {
      if (wledLastColor[id]) pausedColors[id] = { ...wledLastColor[id] };
    }
    activeSceneState = null;
    pausedSceneState = { scene: pausing, elapsed: pausedElapsed, colors: pausedColors };
    console.log(`[Scenes] Paused "${pausing.name}" at ${pausedElapsed.toFixed(1)}s, starting "${scene.name}"`);
  }
  runScene(scene);
  return true;
}

app.post('/api/scenes/stop', (_req, res) => {
  if (activeSceneState) {
    for (const t of activeSceneState.timers) clearTimeout(t);
    activeSceneState = null;
  }
  pausedSceneState = null;
  broadcastSceneState();
  res.json({ ok: true });
});

app.post('/api/scenes/:id/execute', (req, res) => {
  const sceneId = parseInt(req.params.id);
  const scene = loadScenes().find(s => s.id === sceneId);
  if (!scene) return res.status(404).json({ error: 'Scene not found' });
  const ok = triggerScene(scene);
  if (!ok) broadcastSceneState();  // revert client's optimistic UI update
  res.json({ ok });
});

// ── MQTT event trigger ────────────────────────────────────────────────────
const topicLastValues = new Map();  // topic → last value seen

// Grid items opt into history logging via `history: true` (+ optional
// `history_round` step, e.g. 1 for whole-degree temps). Returns the round
// step (possibly undefined/null) if the topic is history-enabled, else null.
function findHistoryConfig(topic) {
  for (const page of pageConfigs) {
    for (const card of (page.cards ?? [])) {
      if (card.type !== 'grid') continue;
      const item = (card.items ?? []).find(i => i.mqtt_topic === topic);
      if (item?.history) return { round: item.history_round };
    }
  }
  return null;
}

function checkEventTriggers(topic, value) {
  const prev = topicLastValues.get(topic);  // undefined on first message
  topicLastValues.set(topic, value);

  const historyConfig = findHistoryConfig(topic);
  if (historyConfig) recordHistory(topic, value, historyConfig.round);

  // Track WLED API colors for server-side fade start colors
  const wledApiMatch = topic.match(/^wled\/([^/]+)\/api$/);
  if (wledApiMatch) {
    try {
      const parsed = JSON.parse(value);
      const col = parsed?.seg?.[0]?.col?.[0];
      if (col) wledLastColor[wledApiMatch[1]] = { r: col[0] ?? 0, g: col[1] ?? 0, b: col[2] ?? 0, w: col[3] ?? 0 };
    } catch {}
  }

  // Scene MQTT triggers — fire on first message too if value already matches
  for (const scene of loadScenes()) {
    if (scene.trigger !== 'mqtt' || scene.trigger_mqtt_topic !== topic) continue;
    const condition = scene.trigger_condition ?? '=';
    const target    = String(scene.trigger_value ?? '').trim();
    const num       = parseFloat(value);
    const prevNum   = parseFloat(prev);
    let triggered = false;
    if (condition === '=') {
      const matches = String(value).trim() === target;
      triggered = prev === undefined ? matches : (matches && String(prev).trim() !== target);
    } else if (!isNaN(num)) {
      const threshold = parseFloat(target);
      if (!isNaN(threshold)) {
        if (prev === undefined) {
          triggered = condition === '>' ? num > threshold : num < threshold;
        } else if (!isNaN(prevNum)) {
          triggered = condition === '>'
            ? (prevNum <= threshold && num > threshold)
            : (prevNum >= threshold && num < threshold);
        }
      }
    }
    if (!triggered) continue;
    if (!isActive()) { console.log(`[Scenes] "${scene.name}" triggered via ${topic} but this Mac is standby, skipped`); continue; }
    wsServer.broadcast({ type: 'scene-trigger', scene_id: scene.id, auto: true });
    triggerScene(scene);
    console.log(`[Scenes] Triggered scene "${scene.name}" via ${topic} ${condition} ${target}`);
  }

  // Skip first message for notification events — no previous value to compare against
  if (prev === undefined) return;

  const num     = parseFloat(value);
  const prevNum = parseFloat(prev);
  const now     = Date.now();

  for (const ev of notifEvents) {
    if (ev.mqtt_topic !== topic) continue;

    let triggered = false;

    if (ev.condition === '=') {
      // String edge: fires when value transitions TO the target
      const target = String(ev.value ?? '').trim();
      triggered = (String(value).trim() === target) && (String(prev).trim() !== target);
    } else {
      // Numeric edge: only process if both values are numbers
      if (isNaN(num) || isNaN(prevNum)) continue;
      const threshold = parseFloat(ev.value);
      if (isNaN(threshold)) continue;

      triggered = ev.condition === '>'
        ? (prevNum <= threshold && num > threshold)   // crossed upward
        : (prevNum >= threshold && num < threshold);  // crossed downward
    }

    if (!triggered) continue;

    // Look up the linked notification rule from any notification card
    let linkedNotif = null;
    if (ev.notification_title) {
      for (const page of pageConfigs) {
        for (const card of (page.cards ?? [])) {
          if (card.type !== 'notification') continue;
          const found = (card.items ?? []).find(i => i.title === ev.notification_title);
          if (found) { linkedNotif = found; break; }
        }
        if (linkedNotif) break;
      }
    }

    const notification = {
      type:      'notification',
      id:        now.toString(36) + Math.random().toString(36).slice(2, 6),
      title:     linkedNotif?.title  || ev.title,
      message:   linkedNotif?.notification_text || `${topic} = ${value} (${ev.condition} ${ev.value})`,
      level:     'warning',
      icon:      linkedNotif?.icon   || '',
      sound1:    linkedNotif?.sound1 || '',
      sound2:    linkedNotif?.sound2 || '',
      timestamp: now,
    };
    notifLog = [notification, ...notifLog].slice(0, MAX_NOTIF_LOG);
    saveNotifLog(notifLog);
    wsServer.broadcast(notification);
    console.log(`[Events] Triggered "${ev.title}" (${topic} ${ev.condition} ${ev.value})`);
  }
}

// ── History ────────────────────────────────────────────────────────────────
app.get('/api/history', (req, res) => {
  const { topic, hours } = req.query;
  if (!topic) return res.status(400).json({ error: 'topic is required' });
  try {
    const sinceMs = Date.now() - (parseFloat(hours) || 24) * 3600_000;
    res.json({ points: queryHistory(topic, sinceMs) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Scene time trigger ────────────────────────────────────────────────────────
function checkSceneTimeTriggers() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const currentTime = `${hh}:${mm}`;
  // JS getDay(): 0=Sun,1=Mon,...,6=Sat  →  remap to 0=Mon..6=Sun
  const jsDay = now.getDay();
  const dayIndex = jsDay === 0 ? 6 : jsDay - 1;

  for (const scene of loadScenes()) {
    if (scene.trigger !== 'time') continue;
    if (scene.trigger_time !== currentTime) continue;
    const days = scene.trigger_days ?? [0,1,2,3,4,5,6];
    if (!days.includes(dayIndex)) continue;
    if (!isActive()) { console.log(`[Scenes] "${scene.name}" time trigger ${currentTime} skipped: this Mac is standby`); continue; }
    wsServer.broadcast({ type: 'scene-trigger', scene_id: scene.id, auto: true });
    triggerScene(scene);
    console.log(`[Scenes] Time-triggered scene "${scene.name}" at ${currentTime}`);
  }
}

// Fire every minute, aligned to the clock minute boundary
function scheduleTimeTrigger() {
  const now = Date.now();
  const msToNextMinute = 60000 - (now % 60000);
  setTimeout(() => {
    checkSceneTimeTriggers();
    setInterval(checkSceneTimeTriggers, 60000);
  }, msToNextMinute);
}
scheduleTimeTrigger();

// Create MQTT client and wire it to the WebSocket server
let automations = null;
const mqttClient = createMqttClient(pageConfigs, wsServer, (topic, value) => {
  checkEventTriggers(topic, value);
  automations?.onMessage(topic, value);
});

// Server-side automations (config/automations.json)
automations = createAutomationEngine({ mqttClient, wsServer });
app.get('/api/automations', (_req, res) => res.json(automations.list()));
app.put('/api/automations/:id/enabled', (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be boolean' });
  if (!automations.setEnabled(req.params.id, req.body.enabled)) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});
app.post('/api/automations', (req, res) => {
  const r = automations.create(req.body);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.put('/api/automations/:id', (req, res) => {
  const r = automations.update(req.params.id, req.body);
  if (r.error) return res.status(r.status ?? 400).json({ error: r.error });
  res.json(r);
});
app.delete('/api/automations/:id', (req, res) => {
  if (!automations.remove(req.params.id)) return res.status(404).json({ error: 'not found' });
  res.json({ ok: true });
});
// All MQTT topics the server has seen (for topic suggestions in editors)
app.get('/api/topics', (_req, res) => res.json(wsServer.knownTopics().sort()));

// Server log ring buffer for the Server Log card (?after=<seq> for new lines only)
app.get('/api/logs', (req, res) => res.json(getLogs(req.query.after)));

// LG webOS TVs: Wake-on-LAN + local control socket over MQTT (lgtv/<id>/cmd).
// Started only once this Mac is the active server (see activeServer.js).
let lgtvStarted = false;
onActiveChange((active) => {
  if (active && !lgtvStarted) { lgtvStarted = true; startLgtvBridge(loadMqttConfig()); }
});

// Victron topic republisher: FlashMQ bridges N/# to .20 without prefix.
// Re-publish as victron/N/# so HA integrations need no changes.
// Also forward victron/R/# → R/# so HA keepalives reach the FlashMQ bridge.
(function startVictronRepublisher() {
  const cfg = loadMqttConfig();
  const brokerUrl = cfg.broker_url || 'mqtt://localhost:1883';
  const client = mqtt.connect(brokerUrl, {
    clientId: `victron-republisher-${machineName()}`,
    username: cfg.username,
    password: cfg.password,
    reconnectPeriod: 5000,
    clean: true,
  });
  client.on('connect', () => {
    console.log('[Victron] Republisher connected');
    client.subscribe(['N/#', 'victron/R/#'], (err) => {
      if (err) console.error('[Victron] Subscribe error:', err.message);
    });
  });
  client.on('message', (topic, payload) => {
    if (!isActive()) return; // standby Mac: the active server republishes
    if (topic.startsWith('N/')) {
      client.publish('victron/' + topic, payload, { retain: false });
    } else if (topic.startsWith('victron/R/')) {
      client.publish(topic.slice('victron/'.length), payload, { retain: false });
    }
  });
  client.on('error', (err) => console.error('[Victron] Republisher error:', err.message));
})();

function sceneTriggerTopics() {
  return [...new Set(loadScenes().filter(s => s.trigger === 'mqtt' && s.trigger_mqtt_topic).map(s => s.trigger_mqtt_topic))];
}

// Subscribe to all event topics and WLED topics after client is created
setTimeout(() => {
  const eventTopics = [...new Set(notifEvents.map(e => e.mqtt_topic).filter(Boolean))];
  if (eventTopics.length) mqttClient.subscribeTopics(eventTopics);
  const sceneTopics = sceneTriggerTopics();
  if (sceneTopics.length) mqttClient.subscribeTopics(sceneTopics);
  if (loadWledDevices().length) mqttClient.subscribeTopics(['wled/#']);
  if (loadLgtvDevices().length) mqttClient.subscribeTopics(['lgtv/#']);
  mqttClient.subscribeTopics(['ir/#']);
}, 2000);

const PORT = process.env.SERVER_PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`[Server] Running at http://localhost:${PORT}`);
  console.log(`[Server] WebSocket available at ws://localhost:${PORT}/ws`);
});

// Watch config/pages for changes and refresh subscriptions
const configDir = path.join(__dirname, '../config/pages');
let debounceTimer = null;
fs.watch(configDir, (_eventType, filename) => {
  if (!filename?.endsWith('.json')) return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    console.log(`[Config] Change detected in ${filename}, reloading...`);
    try {
      pageConfigs = loadAllPageConfigs();
      console.log(`[Config] Loaded ${pageConfigs.length} page(s): ${pageConfigs.map(p => p.name).join(', ')}`);
      mqttClient.refresh(pageConfigs);
    } catch (err) {
      console.error('[Config] Reload failed:', err.message);
    }
  }, 300);
});
