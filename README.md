# Callink Server

Production-ready backend for the **Callink** real-time web messaging application, built with Node.js, Express, TypeScript, raw PostgreSQL (`pg` connection pool), Google OAuth 2.0, JWT HttpOnly cookies, and Socket.IO.

## Technology Stack

- **Runtime & Framework:** Node.js, Express 5, TypeScript
- **Database:** PostgreSQL with `pg` connection pooling and parameterized SQL queries (no ORM)
- **Authentication:** Google OAuth 2.0 (`google-auth-library`) + JWT in `HttpOnly` cookies
- **Real-Time:** Socket.IO
- **Validation & Security:** Zod, Helmet, CORS, `express-rate-limit`, Double-Submit CSRF protection

## Folder Structure

```text
callink-server/
├── database/
│   ├── migrations/
│   │   └── 001_initial_schema.sql
│   └── schema.sql
├── src/
│   ├── config/
│   │   ├── database.ts
│   │   ├── google.ts
│   │   └── index.ts
│   ├── database/
│   │   └── migrate.ts
│   ├── middleware/
│   │   ├── auth.middleware.ts
│   │   ├── csrf.middleware.ts
│   │   ├── error.middleware.ts
│   │   ├── rate-limit.middleware.ts
│   │   └── validate.middleware.ts
│   ├── modules/
│   │   ├── auth/
│   │   ├── conversations/
│   │   ├── messages/
│   │   └── users/
│   ├── routes/
│   │   └── index.ts
│   ├── sockets/
│   │   ├── index.ts
│   │   ├── io.ts
│   │   ├── presence.ts
│   │   ├── socket.auth.ts
│   │   └── socket.events.ts
│   ├── types/
│   │   └── express.d.ts
│   ├── utils/
│   │   ├── app-error.ts
│   │   ├── async-handler.ts
│   │   ├── cookies.ts
│   │   ├── jwt.ts
│   │   └── username.ts
│   ├── app.ts
│   └── server.ts
├── tests/
│   └── api.test.ts
├── .env.example
├── package.json
└── tsconfig.json
```

## Setup & Installation

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` and fill in your credentials:

```env
PORT=8000
NODE_ENV=development
DATABASE_URL=postgresql://username:password@localhost:5432/callink
GOOGLE_CLIENT_ID=your-google-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-google-client-secret
BACKEND_URL=http://localhost:8000
FRONTEND_URL=http://localhost:3000
JWT_SECRET=your-strong-random-secret
JWT_EXPIRES_IN=7d
```

### 3. WebRTC / Calling Configuration

1-to-1 calls use peer-to-peer WebRTC. Group calls use LiveKit.

A STUN-only setup works on the same network but fails between different
networks/NATs. Configure a TURN relay so media can be relayed when a direct
peer-to-peer path cannot be established.

- `STUN_SERVER_URLS` — comma-separated STUN URLs. Defaults to reliable public
  STUN servers when omitted.
- `TURN_SERVER_URLS` — comma-separated TURN base URLs. Each `turn:` URL is
  expanded into UDP, TCP and TLS (`turns:`) variants so calls can connect when
  UDP is blocked.
- `TURN_USERNAME` / `TURN_CREDENTIAL` — static long-term TURN credentials.
- `TURN_SECRET` / `TURN_CREDENTIAL_TTL_SECONDS` — optional coturn REST API
  shared secret. When set, the server issues short-lived credentials instead of
  using the static values.
- `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` — LiveKit group call
  configuration.

```env
STUN_SERVER_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
# Public Open Relay TURN server (replace with your own coturn/Metered server
# for production). Include UDP, TCP and TLS variants for restrictive networks.
TURN_SERVER_URLS=turn:openrelay.metered.ca:80,turn:openrelay.metered.ca:443?transport=tcp,turns:openrelay.metered.ca:443?transport=tcp
TURN_USERNAME=openrelayproject
TURN_CREDENTIAL=openrelayproject
# Optional: time-limited credentials via coturn REST API
TURN_SECRET=
TURN_CREDENTIAL_TTL_SECONDS=3600
```

Call duration semantics: the receiver accepting a call does **not** start the
timer. The server records `started_at` only after a client reports that the
WebRTC `connectionState` is `connected` (the `call:connected` socket event).
If the peer connection never succeeds, the call is saved with
`duration_seconds = 0`.

### 4. Google OAuth 2.0 Setup

In the Google Cloud Console:
1. Create or select an OAuth 2.0 Client ID (Web application).
2. Add Authorized JavaScript origin: `http://localhost:3000` (and `http://localhost:8000`).
3. Add Authorized Redirect URI:
   ```text
   http://localhost:8000/api/auth/google/callback
   ```

### 5. PostgreSQL Setup & Migrations

Run the SQL migration script to create all tables and indexes:

```bash
npm run db:migrate
```

## Development Commands

- `npm run dev` — Start development server with `tsx watch`
- `npm run typecheck` — Run TypeScript type checking
- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run compiled production build
- `npm run db:migrate` — Apply pending SQL migrations
- `npm test` — Run automated integration tests (Vitest + Supertest + Socket.IO client)

## Authentication & CSRF Flow

1. Frontend redirects user to `GET /api/auth/google`.
2. Backend sets an `HttpOnly` OAuth state cookie (`callink_oauth_state`) and redirects to Google.
3. Google redirects to `GET /api/auth/google/callback` with `code` and `state`.
4. Backend validates `state`, exchanges `code`, verifies Google's ID token and `email_verified`, finds or creates the user by `google_id`, signs a JWT, sets:
   - `callink_token` (`HttpOnly` cookie)
   - `callink_csrf` (readable cookie for Double-Submit CSRF protection)
   and redirects to `FRONTEND_URL`.
5. For state-changing requests (`POST`, `PATCH`, `PUT`, `DELETE`) authenticated by cookie, include the header:
   `x-csrf-token: <value from callink_csrf cookie or GET /api/auth/me csrfToken>`

## API Endpoints

### Health
- `GET /health` — Check server and PostgreSQL connection

### Authentication
- `GET /api/auth/google` — Initiate Google OAuth 2.0 login
- `GET /api/auth/google/callback` — Google OAuth callback handler
- `POST /api/auth/logout` — Clear authentication cookies
- `GET /api/auth/me` — Get current authenticated user and CSRF token

### Users & Discovery
- `GET /api/users/me` — Get current user profile
- `PATCH /api/users/me` — Update own profile (`name`, `username`, `bio`, `avatarUrl`)
- `GET /api/users/search?q=&limit=` — Search users by name or username
- `GET /api/users/contacts` — Get recent contacts from existing conversations
- `GET /api/users/:username` — Get public user profile by username

### Conversations
- `GET /api/conversations?search=&page=&limit=` — List user's conversations with last message & unread count
- `POST /api/conversations` — Create or retrieve existing private conversation (`{ participantId }` or `{ username }`)
- `GET /api/conversations/:conversationId` — Get conversation details
- `GET /api/conversations/:conversationId/participants` — Get conversation participants
- `PATCH /api/conversations/:conversationId/pin` — Pin or unpin a conversation (`{ pinned: boolean }`)

### Messages
- `GET /api/conversations/:conversationId/messages?page=&limit=` — Get paginated conversation messages
- `POST /api/conversations/:conversationId/messages` — Send a message (`{ content, messageType?, replyToId? }`)
- `PATCH /api/conversations/:conversationId/read` — Mark all messages in conversation as read
- `PATCH /api/messages/:messageId` — Edit own message (`{ content }`)
- `DELETE /api/messages/:messageId` — Soft-delete own message
- `PATCH /api/messages/:messageId/read` — Mark a specific message as read

## Socket.IO Events

Connect with `withCredentials: true` so the `callink_token` cookie is sent during the handshake.

### Client → Server
- `conversation:join` `{ conversationId }`
- `conversation:leave` `{ conversationId }`
- `message:send` `{ conversationId, content, messageType?, replyToId? }`
- `message:read` `{ messageId }`
- `conversation:read` `{ conversationId }`
- `typing:start` `{ conversationId }`
- `typing:stop` `{ conversationId }`

### Server → Client
- `message:new` — New message persisted and broadcast to conversation room
- `message:updated` — Edited message broadcast
- `message:deleted` — Soft-deleted message broadcast
- `message:status` — Delivery/read status update (`{ messageId, conversationId, userId, status }`)
- `conversation:read` — Bulk read receipt (`{ conversationId, userId, messageIds, status }`)
- `typing:start` / `typing:stop` — Typing indicators
- `user:online` / `user:offline` — Presence & `lastSeen` updates
