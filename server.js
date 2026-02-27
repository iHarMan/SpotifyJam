const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').trim();
const STATE_BACKEND = (process.env.STATE_BACKEND || 'auto').trim().toLowerCase();
const DATA_FILE = process.env.DATA_FILE || path.join(process.cwd(), 'data', 'jam.json');
const REDIS_REST_URL = (process.env.REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const REDIS_REST_TOKEN = (process.env.REDIS_REST_TOKEN || '').trim();
const REDIS_KEY = (process.env.REDIS_KEY || 'spotify_jam_state').trim();
const DEFAULT_TTL_MINUTES = Number(process.env.DEFAULT_TTL_MINUTES || 480);
const MAX_TTL_MINUTES = Number(process.env.MAX_TTL_MINUTES || 10080);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

if (!ADMIN_TOKEN) {
  console.warn('[WARN] ADMIN_TOKEN is not set. A temporary token was generated for this process only.');
}

const runtimeAdminToken = ADMIN_TOKEN || crypto.randomBytes(24).toString('hex');
if (!ADMIN_TOKEN) {
  console.warn(`[WARN] Temporary ADMIN_TOKEN: ${runtimeAdminToken}`);
}

function hasRedisConfig() {
  return Boolean(REDIS_REST_URL && REDIS_REST_TOKEN);
}

function resolveBackend() {
  if (STATE_BACKEND === 'auto') {
    return hasRedisConfig() ? 'upstash' : 'file';
  }
  if (STATE_BACKEND === 'upstash') {
    return 'upstash';
  }
  return 'file';
}

const ACTIVE_BACKEND = resolveBackend();

if (ACTIVE_BACKEND === 'upstash' && !hasRedisConfig()) {
  throw new Error('STATE_BACKEND=upstash requires REDIS_REST_URL and REDIS_REST_TOKEN');
}

function ensureDataDir() {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function emptyState() {
  return { jamUrl: null, expiresAt: null, updatedAt: null };
}

function normalizeState(parsed) {
  if (!parsed || typeof parsed !== 'object') return emptyState();
  return {
    jamUrl: parsed.jamUrl || null,
    expiresAt: parsed.expiresAt || null,
    updatedAt: parsed.updatedAt || null,
  };
}

function readFileState() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      return emptyState();
    }

    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return normalizeState(parsed);
  } catch (err) {
    console.error('[ERROR] Failed to read file state:', err.message);
    return emptyState();
  }
}

function writeFileState(nextState) {
  ensureDataDir();
  fs.writeFileSync(DATA_FILE, JSON.stringify(nextState, null, 2));
}

async function upstashPipeline(commands) {
  const res = await fetch(`${REDIS_REST_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Upstash request failed (${res.status}): ${body}`);
  }

  const payload = await res.json();
  if (!Array.isArray(payload)) {
    throw new Error('Upstash returned an unexpected response shape');
  }

  return payload;
}

async function readUpstashState() {
  try {
    const response = await upstashPipeline([['GET', REDIS_KEY]]);
    const first = response[0] || {};
    if (first.error) {
      throw new Error(first.error);
    }
    if (!first.result) {
      return emptyState();
    }

    const parsed = JSON.parse(String(first.result));
    return normalizeState(parsed);
  } catch (err) {
    console.error('[ERROR] Failed to read Upstash state:', err.message);
    return emptyState();
  }
}

async function writeUpstashState(nextState) {
  const payload = JSON.stringify(nextState);
  const response = await upstashPipeline([['SET', REDIS_KEY, payload]]);
  const first = response[0] || {};
  if (first.error) {
    throw new Error(first.error);
  }
}

async function readState() {
  if (ACTIVE_BACKEND === 'upstash') {
    return readUpstashState();
  }
  return readFileState();
}

async function writeState(nextState) {
  if (ACTIVE_BACKEND === 'upstash') {
    return writeUpstashState(nextState);
  }
  return writeFileState(nextState);
}

function json(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function html(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isActive(state) {
  if (!state.jamUrl || !state.expiresAt) return false;
  return Date.now() < new Date(state.expiresAt).getTime();
}

function sanitizeTtlMinutes(input) {
  const parsed = Number(input);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TTL_MINUTES;
  return Math.min(Math.floor(parsed), MAX_TTL_MINUTES);
}

function isValidSpotifyJamUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;

  try {
    const parsed = new URL(value.trim());
    const allowedHosts = new Set([
      'spotify.link',
      'open.spotify.com',
      'www.open.spotify.com',
      'spotify.com',
      'www.spotify.com',
    ]);

    if (parsed.protocol !== 'https:') return false;
    if (!allowedHosts.has(parsed.hostname)) return false;

    return true;
  } catch {
    return false;
  }
}

function getToken(req, requestUrl) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }

  if (req.headers['x-admin-token']) {
    return String(req.headers['x-admin-token']).trim();
  }

  return requestUrl.searchParams.get('token') || '';
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });

    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Body must be valid JSON'));
      }
    });

    req.on('error', reject);
  });
}

function getPublicBaseUrl(req) {
  if (PUBLIC_BASE_URL) {
    return PUBLIC_BASE_URL.replace(/\/+$/, '');
  }

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const protocol = forwardedProto || 'http';
  const host = req.headers.host || `${HOST}:${PORT}`;
  return `${protocol}://${host}`;
}

function pageTemplate({ title, content }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f7f8fb;
      --card: #ffffff;
      --text: #0f172a;
      --muted: #475569;
      --accent: #16a34a;
      --accent-2: #14532d;
      --warn: #b91c1c;
      --border: #e2e8f0;
    }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif;
      background: radial-gradient(circle at top left, #ecfccb 0%, var(--bg) 45%, #f8fafc 100%);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .card {
      width: min(680px, 100%);
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      box-shadow: 0 12px 28px rgba(15, 23, 42, 0.08);
      padding: 24px;
    }
    h1 { margin: 0 0 8px; font-size: 1.4rem; }
    p { margin: 0 0 12px; color: var(--muted); line-height: 1.5; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 6px; }
    .btn {
      display: inline-block;
      margin-top: 8px;
      padding: 10px 14px;
      border-radius: 10px;
      text-decoration: none;
      font-weight: 700;
      color: #ffffff;
      background: var(--accent);
    }
    .btn:hover { background: var(--accent-2); }
    .error { color: var(--warn); font-weight: 600; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
    ul { margin-top: 8px; }
  </style>
</head>
<body>
  <main class="card">
    ${content}
  </main>
</body>
</html>`;
}

const server = http.createServer(async (req, res) => {
  const requestHost = req.headers.host || `${HOST}:${PORT}`;
  const requestUrl = new URL(req.url || '/', `http://${requestHost}`);
  const state = await readState();

  if (req.method === 'GET' && requestUrl.pathname === '/health') {
    return json(res, 200, {
      ok: true,
      backend: ACTIVE_BACKEND,
      active: isActive(state),
      updatedAt: state.updatedAt,
      expiresAt: state.expiresAt,
    });
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/jam') {
    return json(res, 200, {
      backend: ACTIVE_BACKEND,
      active: isActive(state),
      updatedAt: state.updatedAt,
      expiresAt: state.expiresAt,
      hasJamUrl: Boolean(state.jamUrl),
    });
  }

  if (req.method === 'POST' && requestUrl.pathname === '/api/jam') {
    const token = getToken(req, requestUrl);
    if (token !== runtimeAdminToken) {
      return json(res, 401, { error: 'Unauthorized' });
    }

    try {
      const body = await parseBody(req);
      const jamUrl = String(body.url || '').trim();
      const ttlMinutes = sanitizeTtlMinutes(body.ttlMinutes);

      if (!isValidSpotifyJamUrl(jamUrl)) {
        return json(res, 400, {
          error: 'Invalid Spotify invite URL. Use an https://spotify.link/... or https://open.spotify.com/... URL.',
        });
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
      const nextState = {
        jamUrl,
        updatedAt: now.toISOString(),
        expiresAt,
      };

      try {
        await writeState(nextState);
      } catch (err) {
        return json(res, 500, { error: err.message });
      }

      return json(res, 200, {
        ok: true,
        active: true,
        backend: ACTIVE_BACKEND,
        updatedAt: nextState.updatedAt,
        expiresAt: nextState.expiresAt,
      });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  if (req.method === 'DELETE' && requestUrl.pathname === '/api/jam') {
    const token = getToken(req, requestUrl);
    if (token !== runtimeAdminToken) {
      return json(res, 401, { error: 'Unauthorized' });
    }

    try {
      await writeState({ jamUrl: null, updatedAt: new Date().toISOString(), expiresAt: null });
      return json(res, 200, { ok: true, active: false, backend: ACTIVE_BACKEND });
    } catch (err) {
      return json(res, 500, { error: err.message });
    }
  }

  if (req.method === 'GET' && requestUrl.pathname === '/join') {
    if (isActive(state)) {
      res.writeHead(302, {
        Location: state.jamUrl,
        'Cache-Control': 'no-store',
      });
      return res.end();
    }

    return html(
      res,
      200,
      pageTemplate({
        title: 'No Active Jam',
        content: `
          <h1>No active Spotify Jam right now</h1>
          <p>The host needs to refresh the Jam link first. Ask the driver to share a new Jam invite.</p>
          <p>After the host updates, tap the NFC tag again and you will be redirected automatically.</p>
          <p class="error">Tip: Keep this page open for 10-15 seconds and try again.</p>
        `,
      })
    );
  }

  if (req.method === 'GET' && requestUrl.pathname === '/') {
    const active = isActive(state);
    const joinUrl = `${getPublicBaseUrl(req)}/join`;
    const statusLine = active
      ? `<p><strong>Status:</strong> Active until <span class="mono">${state.expiresAt}</span>.</p>`
      : '<p><strong>Status:</strong> No active Jam.</p>';

    return html(
      res,
      200,
      pageTemplate({
        title: 'Spotify Jam NFC Redirect',
        content: `
          <h1>Spotify Jam NFC Redirect</h1>
          ${statusLine}
          <p>Write this permanent URL to your NFC tag:</p>
          <p class="mono">${joinUrl}</p>
          <p>Guests tap NFC and land in the latest active Jam link without rewriting the tag.</p>
          <ul>
            <li>Guest URL: <code>/join</code></li>
            <li>Host update API: <code>POST /api/jam</code></li>
            <li>Health check: <code>GET /health</code></li>
          </ul>
        `,
      })
    );
  }

  return json(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Spotify Jam NFC redirect server listening on http://${HOST}:${PORT}`);
  console.log(`State backend: ${ACTIVE_BACKEND}`);
  console.log('Use GET /join for NFC payload and POST /api/jam to update invite links.');
});
