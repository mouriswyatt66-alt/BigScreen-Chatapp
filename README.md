# Working In BigScreen Chatapp

Created and maintained by **Wyatt Mouris Developer**.

A fully self-hosted social chat platform. Nothing in this project connects to any external service — the database, realtime layer, profiles, media, voice/video, and logging are all hosted by you.

## What's included

- **Backend API** (`backend/`) — Express + embedded SQLite database (`data/Working In BigScreen Chatapp.db`)
- **Realtime + calling server** (`websocket/`) — a separate self-hosted WebSocket process for live messages, presence, typing, and self-hosted WebRTC voice/video signaling (mesh calls, no third-party SFU)
- **Frontend** (`backend/public/`) — a modern social workspace and realtime single-page client
- **Live logging app** (`logger/`) — a separate web dashboard that streams every log line and opens automatically when the server starts, featuring a **live animated counter of bearer/nonce tokens issued** with an animated throughput bar and sparkline

## Realtime

Everything updates instantly over the self-hosted WebSocket — messages appear the moment they're sent, edits and deletes reflect live, new channels show up without refreshing, and the member list shows **live online/offline presence** as people connect and disconnect. Typing indicators are realtime too.

## Friends, profiles, DMs, and groups

- Search people by username or display name, send friend requests, accept requests, and manage a private friend list.
- Start one-to-one direct messages after becoming friends, with realtime delivery, typing indicators, presence, notifications, unread counts, and read tracking.
- Create private group chats with up to 20 members and manage group membership.
- Open public profile cards showing display name, username, status, bio, presence, and member-since date.
- Edit your display name, status, bio, and presence from Settings.
- Upload a self-hosted PNG, JPEG, WebP, or animated GIF profile picture up to 2 MB. Files stay under `backend/public/uploads/avatars/` and are never sent to another service.
- All current social features are available without billing or paid feature gates.

## Live support chat (self-hosted)

A floating **Live Support** widget sits on the home page (and everywhere in the app) — visible even to logged-out visitors. A guest starts a conversation, gets a signed support-session token, and chats with your team in real time over the self-hosted WebSocket, with **live typing indicators** in both directions. Conversations persist and survive reloads.

Admins reply from the **Support** tab of the Admin Control Center — a live inbox showing every conversation with unread badges, realtime message delivery, guest typing indicators, and one-click close. The admin button glows when new support messages arrive.

## Admin Control Center

The redesigned admin dashboard (🛡 button, admins only) has five tabs:

- **Overview** — live online count, users, messages, servers, open tickets, plus 14-day user-growth and message-activity charts (self-rendered SVG, no external libraries) and a most-active-servers list.
- **Security** — failed/successful logins (24h), locked & disabled accounts, active sessions, JWT token-reuse blocks, tracked nonces, a 14-day login success/failure chart, a suspicious-IP list, and a live security-event feed.
- **Users** — promote/demote and enable/disable accounts (guarded by the admin secret key).
- **Support** — the live support inbox described above.
- **Audit** — the full security audit log.

## Maintenance mode

There's an animated maintenance page at `/maintenance`. Toggle it live from the **Admin dashboard** (requires the admin secret key), or start with `MAINTENANCE_MODE=true`. While it's on, visitors get the animated page (HTTP 503) and it automatically returns them to the app the moment maintenance is turned off.

## Security

- Passwords hashed with bcrypt (12 rounds)
- JWT **bearer** access tokens, each carrying a unique **nonce** (`jti` + `nonce` claim)
- Refresh tokens are rotated on every use, single-use, and stored only as SHA-256 hashes; token-reuse detection revokes the whole token family
- Replay protection via a server-side used-nonce table
- **Cookies that keep you logged in**: an `httpOnly`, `SameSite` refresh cookie restores your session on reload; a readable CSRF cookie backs double-submit CSRF protection
- **Admin secret key**: privileged admin actions require both an admin account *and* the secret key generated in `.secrets.json`
- Helmet security headers + strict Content-Security-Policy
- Global, per-auth, and per-write rate limiting
- Account lockout after repeated failed logins
- Full audit log of security-relevant actions
- WebSocket connections are authenticated against the backend before any data flows

All secrets (JWT keys, internal bridge key, admin secret) are generated automatically on first run and stored in `.secrets.json` at the project root (git-ignored, `0600`). You can override any of them via `.env` (copy from `.env.example`).

## Requirements

- Node.js 18+ (tested on Node 20 LTS)

## License

Copyright © 2026 Wyatt Mouris Developer. Released under the MIT License. Every copy or substantial portion must retain the included copyright and permission notice. See `LICENSE`.

## Run

```bash
npm install
npm start
```

`npm start` launches the backend, the WebSocket/calling server, and the logging app, then opens the live log dashboard and the chat app in your browser.

- Chat app: http://localhost:8080
- Live logs: http://localhost:8090

The **admin secret key** is printed in the terminal on startup (and stored in `.secrets.json`). The **first account you register becomes an administrator**.

To grant admin rights to an existing user or reprint the secret:

```bash
npm run reset-admin <username>
```

## Voice & video calls

Open a voice channel to join a call. Audio/video run peer-to-peer over WebRTC using your own WebSocket server for signaling. Microphone, camera, and speaker preferences are available in Settings and switch live during calls. No STUN/TURN is configured by default, so calls work out of the box on the same local network. To use it across the public internet, run your own coturn server and add it to `RTC_CONFIG` in `backend/public/app.js` — keeping the deployment fully self-hosted.

## Roles, warnings, and server configuration

Server owners and administrators can open the server control center from the server header. It includes server profile configuration, system-channel selection, custom roles with granular permission bits, member role assignment, warning severity and history, realtime warning delivery, and member acknowledgements.

## AI token telemetry

The logger dashboard has a dedicated self-hosted WebSocket counter for Claude, ChatGPT, and other model usage. API clients report provider usage to `POST http://localhost:8090/api/ai-usage` with the generated `AI_USAGE_SECRET` in the `x-ai-usage-secret` header and `provider`, `model`, `inputTokens`, `outputTokens`, and optional `cachedTokens` fields. Reports are persisted in `logs/ai-usage.jsonl` and appear instantly in the animated dashboard. Model provider websites and the Codex desktop client do not expose their private usage stream to arbitrary local websites, so an API client or coding integration must submit its usage metadata.

## Configuration

Copy `.env.example` to `.env` to change ports, hosts, cookie security (`COOKIE_SECURE=true` behind HTTPS), token lifetimes, or to pin your own secrets.

## Ports

| Service    | Default | Env var           |
|------------|---------|-------------------|
| Backend    | 8080    | `BACKEND_PORT`    |
| WebSocket  | 8081    | `WEBSOCKET_PORT`  |
| Logger UI  | 8090    | `LOGGER_PORT`     |
