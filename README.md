# Spotify Jam + NFC (Render + Upstash)

This project solves one core problem:

- NFC stickers should point to one permanent URL.
- Spotify Jam links expire.

Write a stable URL (`https://your-domain.com/join`) to NFC once, then update only the backend Jam target.

## Important platform constraint

As of February 27, 2026, Spotify does not expose a public Web API endpoint to create/refresh Jam sessions programmatically.

So the practical flow is:

1. Host creates Jam inside Spotify app.
2. Host copies/shares Jam invite URL.
3. Host sends that URL to this service (`POST /api/jam`).
4. Guests tap NFC and are redirected from `/join` to the latest active Jam.

## Endpoints

- `GET /join`
  - Redirects (`302`) to active Jam URL if available.
  - Shows a "no active Jam" page if missing/expired.
- `POST /api/jam`
  - Auth required via bearer token.
  - Body: `{ "url": "<spotify invite>", "ttlMinutes": 480 }`
- `DELETE /api/jam`
  - Clears the active Jam URL.
- `GET /api/jam`
  - Returns state metadata (no secret token).
- `GET /health`
  - Health and backend status.

## Local run

```bash
cp .env.example .env
# set ADMIN_TOKEN in .env
set -a; source .env; set +a
npm start
```

Default local URL: `http://127.0.0.1:8787`

## Render + Upstash deployment

This is the recommended free-cost setup for this project style.

### 1. Create Upstash Redis

1. Create a Redis database in Upstash.
2. Copy:
   - `UPSTASH_REDIS_REST_URL`
   - `UPSTASH_REDIS_REST_TOKEN`

### 2. Deploy on Render

1. Push this project to GitHub.
2. In Render, create a new **Web Service** from that repo.
3. Runtime: Node.
4. Build command: *(leave empty)*.
5. Start command: `npm start`.

### 3. Set Render environment variables

Use these values in Render:

- `PORT=10000`
- `HOST=0.0.0.0`
- `PUBLIC_BASE_URL=https://your-render-service.onrender.com`
- `ADMIN_TOKEN=<long-random-secret>`
- `STATE_BACKEND=upstash`
- `REDIS_REST_URL=<UPSTASH_REDIS_REST_URL>`
- `REDIS_REST_TOKEN=<UPSTASH_REDIS_REST_TOKEN>`
- `REDIS_KEY=spotify_jam_state`
- `DEFAULT_TTL_MINUTES=480`
- `MAX_TTL_MINUTES=10080`

`DATA_FILE` is optional in this mode because Redis is used for state.

### 4. Program the NFC sticker

Write this to tag:

- `https://your-render-service.onrender.com/join`

## Host update commands

### Set current Jam URL

```bash
curl -X POST 'https://your-render-service.onrender.com/api/jam' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "url": "https://spotify.link/your-jam-invite",
    "ttlMinutes": 480
  }'
```

### Clear current Jam URL

```bash
curl -X DELETE 'https://your-render-service.onrender.com/api/jam' \
  -H 'Authorization: Bearer YOUR_ADMIN_TOKEN'
```

## One-tap update (recommended)

Use Share Sheet automation so updating Jam is one tap:

- iPhone Shortcuts: receive shared URL from Spotify -> HTTP `POST /api/jam`.
- Android Tasker/MacroDroid: share intent -> HTTP `POST /api/jam`.

## Environment variables

- `PORT` default `8787`
- `HOST` default `127.0.0.1`
- `PUBLIC_BASE_URL` optional (recommended in prod)
- `ADMIN_TOKEN` required for admin endpoints
- `STATE_BACKEND` one of `auto`, `file`, `upstash`
- `REDIS_REST_URL` required for Upstash backend
- `REDIS_REST_TOKEN` required for Upstash backend
- `REDIS_KEY` default `spotify_jam_state`
- `DEFAULT_TTL_MINUTES` default `480`
- `MAX_TTL_MINUTES` default `10080`
- `DATA_FILE` default `./data/jam.json` (used in file backend)

## Security notes

- Keep `ADMIN_TOKEN` private.
- Use HTTPS only in production.
- Do not embed admin token in guest-facing links/pages.
