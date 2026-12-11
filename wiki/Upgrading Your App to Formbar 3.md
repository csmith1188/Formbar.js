# Formbar RC Upgrade Tutorial (Third-Party Apps)

Copy/paste guide for upgrading York Tech / Formbar-integrated Node apps from the **old single-host Formbar** to **Formbar RC** (split client + API).

Reference implementations:

- This repo (`quizbank`) — login, API key auth, classes, polls
- [Art of the Blade](https://github.com/csmith1188/artoftheblade) — login, inventory API, Socket.IO
- Official docs: [Formbar Passport (Oauth Login)](https://github.com/csmith1188/Formbar.js/blob/RC/wiki/Formbar%20Passport%20(Oauth%20Login).md)

---

## 1. What changed in Formbar RC

| Concern | Old (pre-RC) | Formbar RC |
| --- | --- | --- |
| Login UI / OAuth redirect | Same host as API (`AUTH_URL`) | **Client** host (`FORMBAR_CLIENT_URL`) |
| REST + Socket.IO | Same host, often `/api/...` | **API** host (`FORMBAR_API_URL`) under `/api/v1/...` |
| Login token check | Often `jwt.decode()` only | Call `GET /api/v1/user/me` with `Authorization: Bearer <token>` |
| Server-to-Formbar auth | `API: <user api key>` | Same `API` / `api` header, against **API** host |
| Rate limiting | Usually none | May require `X-Anonymous-Client-Id` (32 hex); HTTP **428** means retry with Formbar’s id |

Production defaults at York Tech:

```text
FORMBAR_CLIENT_URL = https://formbeta.yorktechapps.com
FORMBAR_API_URL    = https://formbarapi.yorktechapps.com
```

Local Formbar.js typically uses:

```text
FORMBAR_CLIENT_URL = http://localhost:5173
FORMBAR_API_URL    = http://localhost:420
```

---

## 2. Environment variables

Replace a single `AUTH_URL` with two hosts. Keep `AUTH_URL` as a **legacy alias for the client** if you want backward compatibility.

### `.env` (production example)

```env
PORT=3000
SESSION_SECRET=replace_with_a_random_secret

# Formbar RC
FORMBAR_CLIENT_URL=https://formbeta.yorktechapps.com
FORMBAR_API_URL=https://formbarapi.yorktechapps.com

# Public URL of THIS app (no /login suffix). Must be https in production.
THIS_URL=https://your-app.yorktechapps.com

# Formbar user API key (Manager recommended for admin/inventory/class ops)
API_KEY=your_formbar_api_key

# Optional: stable 32-hex id for Formbar anonymous rate limiting
# FORMBAR_ANONYMOUS_CLIENT_ID=
```

### `.env.example` snippet

```env
FORMBAR_CLIENT_URL=https://formbeta.yorktechapps.com
FORMBAR_API_URL=https://formbarapi.yorktechapps.com
# Legacy alias for FORMBAR_CLIENT_URL (optional)
# AUTH_URL=https://formbeta.yorktechapps.com
THIS_URL=http://localhost:3000
API_KEY=your_formbar_api_key
```

---

## 3. Checklist (do these in order)

1. Add `FORMBAR_CLIENT_URL` + `FORMBAR_API_URL` to `.env`
2. Point OAuth redirects at the **client** `/oauth?redirectURL=...`
3. Verify login tokens with Bearer `/api/v1/user/me` on the **API** (do not `jwt.decode` alone)
4. Move all server Formbar REST calls to `${FORMBAR_API_URL}/api/v1/...`
5. Send OAuth JWTs only as `Authorization: Bearer` — **never** as the `api` header
6. Use `API` / `api` header only for the server’s Formbar **user API key**
7. Behind HTTPS reverse proxies: `trust proxy` + secure session cookies
8. On bad login tokens: return **401**, do **not** redirect back to Formbar (prevents OAuth loops)
9. Optional: add `X-Anonymous-Client-Id` + one retry on HTTP 428 for API-key traffic
10. Optional: Socket.IO client connects to `FORMBAR_API_URL` with `extraHeaders.api`

---

## 4. Minimal Express login (copy/paste)

This is the official Formbar RC pattern. Drop into a new or existing Express app.

```js
const express = require('express');
const session = require('express-session');

const app = express();

function stripTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

const PORT = process.env.PORT || 3000;
const FORMBAR_CLIENT_URL = stripTrailingSlash(
  process.env.FORMBAR_CLIENT_URL || process.env.AUTH_URL || 'https://formbeta.yorktechapps.com'
).replace(/\/oauth$/i, '');
const FORMBAR_API_URL = stripTrailingSlash(
  process.env.FORMBAR_API_URL || 'https://formbarapi.yorktechapps.com'
);
const THIS_URL = stripTrailingSlash(
  (process.env.THIS_URL || `http://localhost:${PORT}`).replace(/\/login$/i, '')
);
const LOGIN_CALLBACK = `${THIS_URL}/login`;

app.set('trust proxy', 1);

const isHttps =
  String(process.env.NODE_ENV || '').toLowerCase() === 'production' ||
  /^https:\/\//i.test(THIS_URL);

app.use(
  session({
    secret: process.env.SESSION_SECRET || 'replace-this-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
    },
  })
);

function requireLogin(req, res, next) {
  if (req.session.formbarToken && req.session.user) return next();
  const loginUrl = new URL('/oauth', FORMBAR_CLIENT_URL);
  loginUrl.searchParams.set('redirectURL', LOGIN_CALLBACK);
  return res.redirect(loginUrl.toString());
}

app.get('/login', async (req, res) => {
  // Already logged in — do not bounce through Formbar again.
  if (!req.query.token && req.session.formbarToken && req.session.user) {
    return res.redirect('/');
  }

  if (!req.query.token) {
    const loginUrl = new URL('/oauth', FORMBAR_CLIENT_URL);
    loginUrl.searchParams.set('redirectURL', LOGIN_CALLBACK);
    return res.redirect(loginUrl.toString());
  }

  const formbarToken = String(req.query.token);

  try {
    // IMPORTANT: Bearer only. Do not send this JWT as the `api` header.
    const meResponse = await fetch(`${FORMBAR_API_URL}/api/v1/user/me`, {
      headers: {
        Authorization: `Bearer ${formbarToken}`,
        Accept: 'application/json',
      },
    });

    if (!meResponse.ok) {
      req.session.destroy(() => {});
      // Do NOT redirect back to Formbar OAuth — that causes an infinite loop.
      return res.status(401).send('Invalid or expired Formbar login token.');
    }

    const mePayload = await meResponse.json();
    const me = mePayload?.data;
    if (!mePayload?.success || !me?.id || !(me.displayName || me.username || me.name)) {
      req.session.destroy(() => {});
      return res.status(401).send('Unable to verify Formbar user.');
    }

    req.session.formbarToken = formbarToken;
    req.session.token = me;
    req.session.user = me.displayName || me.username || me.name;
    req.session.formbarId = Number(me.id);

    return req.session.save(() => res.redirect('/'));
  } catch (err) {
    console.error('Formbar login error:', err);
    req.session.destroy(() => {});
    return res.status(500).send('Unable to complete Formbar login.');
  }
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

app.get('/', requireLogin, (req, res) => {
  res.send(`Logged in as ${req.session.user} (Formbar id ${req.session.formbarId})`);
});

app.listen(PORT, () => {
  console.log(`Listening on ${THIS_URL} (port ${PORT})`);
});
```

### Login flow (what should happen)

1. Browser hits your app → redirect to  
   `{FORMBAR_CLIENT_URL}/oauth?redirectURL={THIS_URL}/login`
2. User signs in on Formbar client
3. Formbar redirects to  
   `{THIS_URL}/login?token={JWT}`
4. Your server verifies with Bearer `/api/v1/user/me` on **API**
5. You store the JWT + profile in **your** session and redirect to `/`

---

## 5. Shared URL helpers (copy/paste)

```js
// lib/formbar-urls.js
function stripTrailingSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function stripOauthSuffix(value) {
  return stripTrailingSlash(value).replace(/\/oauth$/i, '');
}

function getFormbarClientUrl() {
  const raw =
    process.env.FORMBAR_CLIENT_URL ||
    process.env.AUTH_URL ||
    'https://formbeta.yorktechapps.com';
  return stripOauthSuffix(raw) || 'https://formbeta.yorktechapps.com';
}

function getFormbarApiUrl() {
  const raw = process.env.FORMBAR_API_URL || '';
  if (raw) return stripTrailingSlash(raw);

  // Legacy single-host: AUTH_URL used for both OAuth and API
  const legacy = process.env.AUTH_URL;
  if (legacy) {
    const base = stripOauthSuffix(legacy);
    if (base && !/formbeta\.yorktechapps\.com$/i.test(base)) return base;
  }
  return 'https://formbarapi.yorktechapps.com';
}

/** REST base including /api/v1 (no trailing slash) */
function getFormbarApiBase() {
  const apiUrl = getFormbarApiUrl();
  if (!apiUrl) return null;
  if (/\/api\/v1$/i.test(apiUrl)) return apiUrl;
  if (/\/api$/i.test(apiUrl)) return `${apiUrl}/v1`;
  return `${apiUrl}/api/v1`;
}

module.exports = {
  getFormbarClientUrl,
  getFormbarApiUrl,
  getFormbarApiBase,
};
```

---

## 6. Server API key calls (copy/paste)

Use the Formbar **user API key** from `.env` for server-side admin calls (classes, polls, inventory, acting for students).

```js
async function formbarApiGet(pathName) {
  const base = getFormbarApiBase(); // from helpers above
  const apiKey = process.env.API_KEY;
  const url = `${base}${pathName.startsWith('/') ? pathName : `/${pathName}`}`;

  const response = await fetch(url, {
    headers: {
      api: apiKey,
      API: apiKey,
      Accept: 'application/json',
    },
  });

  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }

  if (!response.ok) {
    const message =
      payload?.error?.message ||
      payload?.message ||
      (typeof payload?.error === 'string' ? payload.error : null) ||
      `Formbar API ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.payload = payload;
    throw err;
  }

  return payload;
}

// Examples:
// await formbarApiGet('/user/me');
// await formbarApiGet(`/user/${formbarId}/class`);
// await formbarApiGet(`/user/${formbarId}/classes`);
// await formbarApiGet(`/class/${classId}/students`);
```

### Auth header rules (important)

| Credential | Header | Use for |
| --- | --- | --- |
| OAuth redirect JWT | `Authorization: Bearer <jwt>` | Login verify, calls **as that user** |
| Server `API_KEY` | `api: <key>` (and/or `API: <key>`) | Server-side Formbar admin/inventory/class ops |
| Never | OAuth JWT in `api` | Causes `Invalid API key` and login loops |

---

## 7. `X-Anonymous-Client-Id` + HTTP 428 (copy/paste)

Formbar may rate-limit anonymous callers and require a 32-hex client id. If the response is **428**, read `X-Anonymous-Client-Id` from the **response** headers and retry once.

```js
const crypto = require('crypto');

const ANONYMOUS_CLIENT_HEADER = 'X-Anonymous-Client-Id';
const ANONYMOUS_CLIENT_ID_RE = /^[a-f0-9]{32}$/;

function createAnonymousClientId() {
  return crypto.randomBytes(16).toString('hex');
}

function normalizeAnonymousClientId(value) {
  const trimmed = String(value || '').trim();
  return ANONYMOUS_CLIENT_ID_RE.test(trimmed) ? trimmed : null;
}

let anonymousClientId =
  normalizeAnonymousClientId(process.env.FORMBAR_ANONYMOUS_CLIENT_ID) ||
  createAnonymousClientId();

function readAnonymousClientId(response) {
  if (!response?.headers || typeof response.headers.get !== 'function') return null;
  return response.headers.get(ANONYMOUS_CLIENT_HEADER) || null;
}

async function formbarFetchWithAnonymousClient(url, options = {}) {
  async function sendOnce(clientId) {
    const headers = {
      ...(options.headers || {}),
      ...(clientId ? { [ANONYMOUS_CLIENT_HEADER]: clientId } : {}),
    };
    return fetch(url, { ...options, headers });
  }

  let clientId = normalizeAnonymousClientId(anonymousClientId) || createAnonymousClientId();
  anonymousClientId = clientId;

  let response = await sendOnce(clientId);
  const responseClientId = normalizeAnonymousClientId(readAnonymousClientId(response));
  if (responseClientId) anonymousClientId = responseClientId;

  if (!response.ok && response.status === 428 && responseClientId) {
    response = await sendOnce(responseClientId);
    const retried = normalizeAnonymousClientId(readAnonymousClientId(response));
    if (retried) anonymousClientId = retried;
  }

  return response;
}
```

**Note:** Login Bearer `/user/me` usually does **not** need this. Use it for API-key / inventory / class traffic that hits Formbar’s anonymous rate limiter.

Full shared helper used by QuizBank: [`lib/formbar-http.js`](lib/formbar-http.js).

---

## 8. Socket.IO to Formbar API (optional)

```js
const { io } = require('socket.io-client');

const FORMBAR_API_URL = process.env.FORMBAR_API_URL || 'https://formbarapi.yorktechapps.com';
const API_KEY = process.env.API_KEY;

if (FORMBAR_API_URL && API_KEY && API_KEY !== 'your_api_key') {
  const formbarSocket = io(FORMBAR_API_URL, {
    extraHeaders: {
      api: API_KEY,
      // optional:
      // 'X-Anonymous-Client-Id': anonymousClientId,
    },
    reconnectionAttempts: 5,
  });

  formbarSocket.on('connect', () => console.log('Connected to Formbar API'));
  formbarSocket.on('connect_error', (err) =>
    console.warn('Formbar socket warning:', err.message)
  );
}
```

Socket `connect` only means the transport worked. It does **not** prove the REST `API_KEY` is valid.

---

## 9. Common breakages and fixes

### OAuth redirect loop (`/oauth?redirectURL=...` forever)

Causes:

1. Login verify fails, then app redirects **back** to Formbar OAuth
2. Session cookie not sticking (HTTPS proxy without `trust proxy` / `secure` cookies)
3. OAuth JWT sent as `api` header → Formbar rejects → verify fails → loop

Fixes:

- Verify with **Bearer only**
- On failure return **401**, do not `res.redirect(oauthUrl)`
- Set `THIS_URL=https://your-public-host` (exact public base)
- `app.set('trust proxy', 1)` and `cookie.secure = true` behind HTTPS

### `Invalid API key provided`

- Regenerate a **current RC** user API key on Formbar (Manager if you need `global.users.manage`)
- Confirm calls go to `FORMBAR_API_URL`, not the client host
- Do not put the OAuth JWT in the `api` header

### `Too many requests` / HTTP 428

- Add `X-Anonymous-Client-Id` (32 hex)
- On 428, retry once with the id from the response header
- For bulk migrations, rate-limit grants (e.g. 5/sec)

### Classes / polls 404 after upgrade

- Old path: `{AUTH_URL}/api/user/...` or `{AUTH_URL}/api/class/...`
- RC path: `{FORMBAR_API_URL}/api/v1/user/...` and `/api/v1/class/...`

---

## 10. Search-and-replace map

| Find in old app | Replace with |
| --- | --- |
| `AUTH_URL` used for OAuth | `FORMBAR_CLIENT_URL` |
| `AUTH_URL` used for REST | `FORMBAR_API_URL` |
| `${AUTH_URL}/oauth?...` | `${FORMBAR_CLIENT_URL}/oauth?...` |
| `${AUTH_URL}/api/...` | `${FORMBAR_API_URL}/api/v1/...` |
| `${AUTH_URL}/api/me` | `${FORMBAR_API_URL}/api/v1/user/me` |
| `jwt.decode(req.query.token)` as sole auth | Bearer `GET /api/v1/user/me` |
| Failed login → `redirect(oauthUrl)` | `401` error page |

---

## 11. Smoke test

1. Set env vars; restart the app
2. Open `/login` → should land on **formbeta** (or local client) OAuth
3. After login, callback should be `https://your-app/.../login?token=...`
4. App should land on `/` with a session (not bounce to OAuth again)
5. Server log: Bearer `/user/me` succeeds
6. If you use `API_KEY`: `GET /api/v1/user/me` with `api: API_KEY` returns the key owner
7. Optional: Socket.IO logs `Connected to Formbar API`

---

## 12. QuizBank-specific files (this repo)

| File | Role after RC upgrade |
| --- | --- |
| [`lib/formbar-http.js`](lib/formbar-http.js) | Client/API URLs, anonymous client, `formbarFetch` / `formbarAxios` |
| [`lib/formbar-auth.js`](lib/formbar-auth.js) | OAuth Bearer verify + API-key auth for `/api` |
| [`lib/formbar-classes.js`](lib/formbar-classes.js) | Class sync via `/api/v1` |
| [`lib/formbar-polls.js`](lib/formbar-polls.js) | Live polls via `/api/v1` |
| [`app.js`](app.js) | OAuth redirect, session cookies, optional Formbar socket |
| [`.env.example`](.env.example) | RC env template |

You can copy `lib/formbar-http.js` into another Node app almost as-is, then wire login like §4.
