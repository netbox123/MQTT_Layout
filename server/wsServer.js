import { WebSocketServer, WebSocket } from 'ws';
import { EventEmitter } from 'events';

export function createWsServer({ guestTopics = () => new Set() } = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();
  const emitter = new EventEmitter();
  const topicCache = new Map();
  let mqttStatusCache = null;
  let sceneStateCache = null;

  wss.on('connection', (ws, req) => {
    clients.add(ws);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    // Behind Caddy the socket is always ::1; the real client is in X-Forwarded-For
    const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
    const ip = (fwd || req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
    ws.clientIp = ip;
    // Guest = internet without login (Caddy sets X-Guest): read-only, only the public pages' topics
    ws.guest = req.headers['x-guest'] === '1';
    if (ws.guest) ws.topics = guestTopics();
    console.log(`[WS] ${ws.guest ? 'Guest' : 'Client'} connected from ${ip}. Total: ${clients.size}`);

    // Send all known values to the new client immediately
    for (const [topic, value] of topicCache) {
      if (ws.guest && !ws.topics.has(topic)) continue;
      ws.send(JSON.stringify({ topic, value }));
    }
    if (mqttStatusCache !== null) {
      ws.send(JSON.stringify({ type: 'mqtt_status', status: mqttStatusCache }));
    }
    if (sceneStateCache !== null && !ws.guest) {
      ws.send(JSON.stringify(sceneStateCache));
    }

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
        } else if (msg.type === 'publish' && msg.topic && ws.guest) {
          console.warn(`[WS] Ignored publish from guest ${ws.clientIp}: ${msg.topic}`);
          // The browser may have logged in after this socket opened (it then has the login cookie):
          // close it so the frontend reconnects (3 s) and, if logged in, gets a full connection.
          ws.close(4001, 'read-only');
        } else if (msg.type === 'publish' && msg.topic) {
          emitter.emit('frontend_publish', { topic: msg.topic, value: msg.value ?? '', retain: msg.retain === true });
        }
      } catch {
        console.warn('[WS] Invalid message from client:', data.toString());
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      console.log(`[WS] Client ${ws.clientIp} disconnected. Total: ${clients.size}`);
    });

    ws.on('error', (err) => {
      console.error('[WS] Client error:', err.message);
      clients.delete(ws);
    });
  });

  // Prune clients whose TCP connection died without a close/error event
  // (e.g. laptop went to sleep) — a plain ws-protocol ping/pong, separate
  // from the app-level ping/pong used by the frontend to detect the same
  // thing on its side.
  setInterval(() => {
    for (const ws of clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        clients.delete(ws);
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);

  wss.broadcast = (payload) => {
    if (payload.topic !== undefined) {
      // An empty payload clears a retained topic: forget it instead of caching ''
      if (payload.value === '') topicCache.delete(payload.topic);
      else topicCache.set(payload.topic, payload.value);
    }
    if (payload.type === 'mqtt_status') {
      mqttStatusCache = payload.status;
    }
    if (payload.type === 'scene-state') {
      sceneStateCache = payload;
    }
    const message = JSON.stringify(payload);
    const forGuests = payload.topic !== undefined || payload.type === 'mqtt_status';
    for (const ws of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.guest && !(forGuests && (payload.topic === undefined || ws.topics.has(payload.topic)))) continue;
      ws.send(message);
    }
  };

  wss.on = emitter.on.bind(emitter);
  wss.knownTopics = () => [...topicCache.keys()];

  return wss;
}
