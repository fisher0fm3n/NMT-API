// routes/midnight_party.js
// The New Jerusalem: Dec 6th Midnight Party Celebration (New Media Ministries): the service behind
// its invitation site. A guest accepts with KingsChat; the service keeps them in the `midnightparty`
// database and issues their pass on KingsPass. (It can also tell them on KingsChat once the pass is
// out, but that is off unless MIDNIGHTPARTY_KC_MESSAGES=on.)
//
// Model (database `midnightparty`, Postgres; its tables are made on first use)
//   guests     one row per KingsChat account: who they are, their KingsPass pass (issued once: the
//              row is held while it goes out, so two calls can't both issue it) and the KingsChat
//              message that tells them (sent once). As on the LoveWorld Expo, the pass is issued in
//              the name the guest gives (title, first and last name: PATCH /midnightparty/me), so it
//              waits until they have. signup_link records which of the site's two invitation links
//              the guest registered by ('main', or 'gec-lec' for GEC and LEC): the site shows each its
//              uniform. It's recorded once (signup_link_at) and never changes after.
//   settings   this service's own values (the token signing key when none is set)
//
// Auth: POST /midnightparty/auth/kingschat exchanges the KingsChat sign-in code (or a KingsChat
// accessToken) for an access token (HS256 JWT, 30 days). Signed-in calls send
// `Authorization: Bearer <accessToken>`, plus `x-api-key` when MIDNIGHTPARTY_API_KEY is set.
//
// Laid out like routes/loveworld_expo.js, so the two read alike. Settings: MIDNIGHTPARTY_API.md.

const { Router } = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const ENV_FILE = path.join(__dirname, "..", ".env");
if (!process.env.MIDNIGHTPARTY_SKIP_ENV_FILE) {
  try { require("dotenv").config({ path: ENV_FILE, quiet: true }); } catch { /* the environment only */ }
}

/* ---------------------------------------------------------------------------
 * ENV
 * ------------------------------------------------------------------------- */

const env = (...names) => names.map((n) => process.env[n]).find((v) => v != null && v !== "");

// Unset: no app key is asked for.
const API_KEY = env("MIDNIGHTPARTY_API_KEY") || "";
// The invitation site's KingsChat client (its registration's redirect is the site's /auth/kingschat/callback).
const KC_CLIENT_ID = env("MIDNIGHTPARTY_KC_CLIENT_ID") || "9b8f955e-bdf8-4e8c-aa65-c99a93a5dc5a";
// The api-key of the KingsChat project the client belongs to: sent when reading a profile, and the
// messages go out as the project's own KingsChat profile with it.
const KC_API_KEY = env("MIDNIGHTPARTY_KC_API_KEY") || "";
const KC_TOKEN_URL = env("MIDNIGHTPARTY_KC_TOKEN_URL") || "https://connect.kingsch.at/developer/api/oauth2/token";
const KC_PROFILE_URL = env("MIDNIGHTPARTY_KC_PROFILE_URL") || "https://connect.kingsch.at/developer/api/user/profile";
const KC_MESSAGES_URL = env("MIDNIGHTPARTY_KC_MESSAGES_URL") || "https://connect.kingsch.at/developer/api/messages";
const KC_LOGIN_URL = "https://accounts.kingschat.online/log-in";
// Guests get no KingsChat message: their pass is on KingsPass. MIDNIGHTPARTY_KC_MESSAGES=on turns
// the pass message back on (it needs the api-key too).
const messagesOn = () => (env("MIDNIGHTPARTY_KC_MESSAGES") || "off").toLowerCase() === "on" && !!KC_API_KEY;
const KC_TIMEOUT_MS = 15000;
// The invitation site, e.g. https://midnightparty.example (the link in the KingsChat message).
const SITE_URL = (env("MIDNIGHTPARTY_SITE_URL") || "").replace(/\/+$/, "");

// KingsPass: the server (with or without its /api), the event's token (X-EVENT-TOKEN) and the
// ticket each guest gets ("Dec 6th Midnight Party", free, on event 1984).
const KINGSPASS_URL = (env("MIDNIGHTPARTY_KINGSPASS_URL") || "https://kingspass.org").replace(/\/+$/, "").replace(/\/api$/i, "");
const KINGSPASS_EVENT_TOKEN = env("MIDNIGHTPARTY_KINGSPASS_EVENT_TOKEN") || "";
const KINGSPASS_TICKET_ID = env("MIDNIGHTPARTY_KINGSPASS_TICKET_ID") || "2624";
const KINGSPASS_TIMEOUT_MS = 20000;

const ACCESS_TTL = Number(env("MIDNIGHTPARTY_ACCESS_TTL_SECONDS") || 30 * 86400);

// The site's invitation links (guests.signup_link): its own address, and /gec-lec for GEC and LEC.
const SIGNUP_LINKS = ["main", "gec-lec"];

const EVENT = {
  name: "The New Jerusalem",
  title: "Dec 6th Midnight Party Celebration",
  organiser: "New Media Ministries",
  startsAt: "2026-12-06T00:00:00+01:00",
  dateLabel: "Sunday, 6 December 2026",
};

/* ---------------------------------------------------------------------------
 * DB
 * ------------------------------------------------------------------------- */

/**
 * Where the database is: MIDNIGHTPARTY_DATABASE_URL (its own user, `midnightparty`), else the main
 * Postgres server's shared PCO_FN_DB_* settings with the database `midnightparty`.
 */
function dbConfig() {
  const own = env("MIDNIGHTPARTY_DATABASE_URL");
  if (own) return { connectionString: own };
  if (env("PCO_FN_DB_PASSWORD")) return require("../lib/config").pgConfig("midnightparty");
  return null;
}
const poolConfig = dbConfig();
const DB_MISSING = poolConfig
  ? ""
  : "The Midnight Party database is not set up on this server: add MIDNIGHTPARTY_DATABASE_URL to its .env (postgres://midnightparty:password@host:5432/midnightparty).";
if (DB_MISSING) console.error(`[midnightparty] ${DB_MISSING}`);
const pool = new Pool({ ...(poolConfig || {}), max: Number(env("MIDNIGHTPARTY_DB_POOL_SIZE") || 10) });
pool.on("error", (err) => console.error("[midnightparty] idle pg client error:", err.message));

const q = async (text, params = []) => (await pool.query(text, params)).rows;
const q1 = async (text, params = []) => (await q(text, params))[0] || null;

// Every statement is safe to run again. `guests` is the same table the invitation site first made.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS guests (
    id               bigserial PRIMARY KEY,
    -- The guest's invitation reference, shown on their pass (NJ-XXXXXX).
    reference        text NOT NULL UNIQUE,
    -- KingsChat's profile.id: the id its messages API addresses a person by.
    kc_user_id       text NOT NULL UNIQUE,
    -- Every id KingsChat gave for the person (kcID, id, userID), for matching later.
    kc_ids           text[] NOT NULL DEFAULT '{}',
    username         text,
    name             text,
    first_name       text,
    last_name        text,
    email            text,
    phone            text,
    avatar           text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    last_sign_in_at  timestamptz NOT NULL DEFAULT now(),
    sign_ins         integer NOT NULL DEFAULT 1,
    -- The KingsPass pass: pending until KingsPass has added the guest to the event.
    pass_status      text NOT NULL DEFAULT 'pending' CHECK (pass_status IN ('pending', 'issued', 'failed')),
    pass_ticket_id   text,
    pass_attendee_id text,
    pass_code        text,
    pass_response    jsonb,
    pass_error       text,
    pass_attempts    integer NOT NULL DEFAULT 0,
    pass_issued_at   timestamptz,
    -- The KingsChat message, sent once the pass is issued ('sending' while it goes out; 'skipped'
    -- when there's no api-key, messages are off, or the guest is the project's own profile).
    message_status   text NOT NULL DEFAULT 'pending' CHECK (message_status IN ('pending', 'sending', 'sent', 'failed', 'skipped')),
    message_id       text,
    message_error    text,
    message_sent_at  timestamptz
  );
  -- The guest's title (Pastor, Sis., Dr., …), given with their first and last name before the pass is
  -- issued. Until they give it, KingsChat's names can still change at each sign-in; after, they're kept.
  ALTER TABLE guests ADD COLUMN IF NOT EXISTS title text;
  -- Which invitation link the guest came by: 'main' (the site's own address, for Regional and Zonal
  -- Pastors and staff members) or 'gec-lec' (its /gec-lec link). Guests from before it was asked came
  -- by the main link.
  ALTER TABLE guests ADD COLUMN IF NOT EXISTS signup_link text NOT NULL DEFAULT 'main' CHECK (signup_link IN ('main', 'gec-lec'));
  -- When the site recorded that link: the first time the guest opened their pass, right after they
  -- registered. Until then they're shown the main link's uniform; once it's recorded it never changes.
  ALTER TABLE guests ADD COLUMN IF NOT EXISTS signup_link_at timestamptz;
  -- Guests the site had already recorded as GEC & LEC (before signup_link_at was kept) stay that way.
  UPDATE guests SET signup_link_at = now() WHERE signup_link = 'gec-lec' AND signup_link_at IS NULL;
  CREATE INDEX IF NOT EXISTS guests_created_at_idx ON guests (created_at DESC);
  CREATE INDEX IF NOT EXISTS guests_pass_status_idx ON guests (pass_status);
  CREATE TABLE IF NOT EXISTS settings (
    key   text PRIMARY KEY,
    value text NOT NULL
  );
`;

let schemaReady = null;
function ensureSchema() {
  if (DB_MISSING) return Promise.reject(Object.assign(new Error(DB_MISSING), { statusCode: 503 }));
  if (!schemaReady) schemaReady = pool.query(SCHEMA).then(() => undefined).catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const ok = (res, payload = {}) => res.json({ status: true, ...payload });
const fail = (res, http, error, message) => res.status(http).json({ status: false, error, message });
const clean = (v, max = 4000) => String(v ?? "").trim().slice(0, max);
const str = (v) => (v == null || v === "" ? null : String(v));
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/* ---------------------------------------------------------------------------
 * Tokens
 * ------------------------------------------------------------------------- */

let secretPromise = null;
function tokenSecret() {
  if (env("MIDNIGHTPARTY_TOKEN_SECRET")) return Promise.resolve(env("MIDNIGHTPARTY_TOKEN_SECRET"));
  if (!secretPromise) {
    secretPromise = (async () => {
      await ensureSchema();
      await q(`INSERT INTO settings (key, value) VALUES ('token_secret', $1) ON CONFLICT (key) DO NOTHING`, [crypto.randomBytes(48).toString("base64url")]);
      return (await q1(`SELECT value FROM settings WHERE key = 'token_secret'`)).value;
    })().catch((err) => { secretPromise = null; throw err; });
  }
  return secretPromise;
}

async function signAccess(payload) {
  const secret = await tokenSecret();
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ACCESS_TTL }));
  const sig = b64url(crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

async function verifyAccess(token) {
  const [head, body, sig] = String(token || "").split(".");
  if (!head || !body || !sig) return null;
  const expected = b64url(crypto.createHmac("sha256", await tokenSecret()).update(`${head}.${body}`).digest());
  if (!safeEqual(expected, sig)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.sub || (payload.exp && payload.exp < Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function requireAppKey(req, res, next) {
  if (!API_KEY) return next();
  const given = (req.header("x-api-key") || "").trim();
  if (!given || !safeEqual(given, API_KEY)) return fail(res, 401, "unauthorized_api_key", "Invalid or missing x-api-key.");
  next();
}

function bearerToken(req) {
  const m = (req.header("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : (req.header("x-user-token") || "").trim() || null;
}

/** The signed-in guest's id on req.guestId, or 401. */
const requireGuest = asyncHandler(async (req, res, next) => {
  const token = bearerToken(req);
  if (!token) return fail(res, 401, "no_token", "Accept your invitation with KingsChat to continue.");
  const payload = await verifyAccess(token);
  if (!payload || !/^\d+$/.test(String(payload.sub))) return fail(res, 401, "invalid_token", "Your session has expired. Sign in with KingsChat again.");
  const row = await q1(`SELECT id FROM guests WHERE id = $1`, [payload.sub]);
  if (!row) return fail(res, 401, "guest_not_found", "Sign in with KingsChat again.");
  req.guestId = String(row.id);
  next();
});

/* ---------------------------------------------------------------------------
 * KingsChat
 * ------------------------------------------------------------------------- */

/** KingsChat sign-in code → KingsChat access token, or null. */
async function exchangeKcCode(code) {
  const resp = await fetch(KC_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ grant_type: "code", client_id: KC_CLIENT_ID, code }),
    signal: AbortSignal.timeout(KC_TIMEOUT_MS),
  }).catch((err) => { console.error(`[midnightparty] KingsChat token: no answer: ${err.message}`); return null; });
  if (!resp) return null;
  const json = await resp.json().catch(() => null);
  const accessToken = json?.access_token ?? json?.accessToken ?? null;
  if (!resp.ok || !accessToken) {
    console.error(`[midnightparty] KingsChat token refused: ${resp.status} ${json?.error || ""} ${json?.message || ""}`.replace(/\s+/g, " ").trim());
    return null;
  }
  return String(accessToken);
}

/** The person's KingsChat profile, read with every field name KingsChat has used; null when refused. */
async function fetchKcProfile(accessToken) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${accessToken}`, ...(KC_API_KEY ? { "api-key": KC_API_KEY } : {}) };
  const resp = await fetch(KC_PROFILE_URL, { headers, signal: AbortSignal.timeout(KC_TIMEOUT_MS) })
    .catch((err) => { console.error(`[midnightparty] KingsChat profile: no answer: ${err.message}`); return null; });
  if (!resp) return null;
  const json = await resp.json().catch(() => null);
  const p = json?.profile ?? json?.user ?? (isObj(json) && (json.username || json.kcID || json.id) ? json : null);
  if (!resp.ok || !p) {
    console.error(`[midnightparty] KingsChat profile refused: ${resp.status} ${json?.error || ""} ${json?.message || ""}`.replace(/\s+/g, " ").trim());
    return null;
  }
  const u = isObj(p.user) ? p.user : p;
  const pick = (...keys) => { for (const k of keys) { const v = p[k] ?? u[k]; if (v != null && v !== "") return v; } return null; };
  const ids = [...new Set([p.id, u.id, p.kcID, u.kcID, p.userID, u.userID].map(str).filter(Boolean))];
  // profile.id: the id KingsChat's messages API addresses a person by.
  const userId = str(p.id) ?? str(u.id) ?? ids[0] ?? null;
  if (!userId) return null;
  const full = str(pick("name"));
  let firstName = str(pick("firstName", "first_name"));
  let lastName = str(pick("lastName", "last_name"));
  if (!firstName && !lastName && full) {
    const parts = full.trim().split(/\s+/);
    firstName = parts[0] || null;
    lastName = parts.slice(1).join(" ") || null;
  }
  const username = str(pick("username"))?.replace(/^@/, "") ?? null;
  return {
    userId,
    ids,
    username,
    name: full || [firstName, lastName].filter(Boolean).join(" ") || username,
    firstName,
    lastName,
    email: str(pick("emailAddress", "email")),
    phone: str(pick("phoneNumber", "phone_number", "phone")),
    avatar: str(pick("profilePicture", "avatar", "displayPicture", "avatarUrl", "avatar_url", "picture")),
  };
}

const KC_TEXT_LIMIT = 1000; // bytes: KingsChat turns a longer text into a file

/** One KingsChat message, sent as the project's own profile: { ok, messageId } or { ok: false, error, skipped? }. */
async function sendKcMessage(recipientId, text, label = "") {
  if (!messagesOn()) return { ok: false, skipped: true, error: KC_API_KEY ? "messages are off (MIDNIGHTPARTY_KC_MESSAGES isn't on)" : "no KingsChat api-key (MIDNIGHTPARTY_KC_API_KEY)" };
  let body = text;
  while (Buffer.byteLength(body, "utf8") > KC_TEXT_LIMIT) body = body.slice(0, -20);
  const tag = `[midnightparty] KingsChat message${label ? ` ${label}` : ""}`;
  let resp;
  try {
    resp = await fetch(KC_MESSAGES_URL, {
      method: "POST",
      headers: { "api-key": KC_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ recipient_id: recipientId, message: { body: { text: { body } } } }),
      signal: AbortSignal.timeout(KC_TIMEOUT_MS),
    });
  } catch (err) {
    console.log(`${tag} ← no answer: ${err.message}`);
    return { ok: false, error: `unreachable: ${err.message}` };
  }
  const raw = await resp.text().catch(() => "");
  console.log(`${tag} → ${recipientId} ← ${resp.status} ${raw.slice(0, 300)}`);
  let json = null;
  try { json = JSON.parse(raw); } catch { /* not JSON: the gateway's HTML, say */ }
  if (!resp.ok || json?.status !== "ok") {
    // The guest is the project's own KingsChat profile: not an outage, just no one to tell.
    if (json?.error === "cannot_send_to_self") return { ok: false, skipped: true, error: "cannot_send_to_self" };
    return { ok: false, error: `${resp.status} ${json?.error || ""} ${typeof json?.message === "string" ? json.message : json ? "" : raw.slice(0, 200)}`.replace(/\s+/g, " ").trim() };
  }
  return { ok: true, messageId: isObj(json.message) ? str(json.message.id) : null };
}

/* ---------------------------------------------------------------------------
 * Guests
 * ------------------------------------------------------------------------- */

const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newReference = () => `NJ-${Array.from({ length: 6 }, () => REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)]).join("")}`;

/** Whether the guest still has to give the name their pass is issued in (title, first and last name). */
const detailsNeeded = (g) => !(g.title?.trim() && g.first_name?.trim() && g.last_name?.trim());

/**
 * The guest as the site gets them. detailsNeeded: their pass waits for their title and name.
 * signupLinkRecorded: the invitation link they registered by is recorded, and won't change.
 */
function shapeGuest(r) {
  if (!r) return null;
  return {
    id: Number(r.id), reference: r.reference, username: r.username, name: r.name,
    title: r.title, firstName: r.first_name, lastName: r.last_name, detailsNeeded: detailsNeeded(r), signupLink: r.signup_link,
    signupLinkRecorded: r.signup_link_at != null,
    email: r.email, phone: r.phone, avatar: r.avatar, createdAt: r.created_at, lastSignInAt: r.last_sign_in_at, signIns: r.sign_ins,
    passStatus: r.pass_status, passTicketId: r.pass_ticket_id, passAttendeeId: r.pass_attendee_id, passCode: r.pass_code,
    passError: r.pass_error, passIssuedAt: r.pass_issued_at, messageStatus: r.message_status, messageSentAt: r.message_sent_at,
  };
}

/** Adds the KingsChat account as a guest, or brings their details up to date: { guest (a row), created }. */
async function upsertGuest(p) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const row = await q1(
        `INSERT INTO guests (reference, kc_user_id, kc_ids, username, name, first_name, last_name, email, phone, avatar)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (kc_user_id) DO UPDATE SET
           kc_ids = EXCLUDED.kc_ids,
           username = COALESCE(EXCLUDED.username, guests.username),
           name = COALESCE(EXCLUDED.name, guests.name),
           -- The names the guest confirmed (with their title) stay; until then KingsChat's are used.
           first_name = CASE WHEN guests.title IS NULL THEN COALESCE(EXCLUDED.first_name, guests.first_name) ELSE guests.first_name END,
           last_name = CASE WHEN guests.title IS NULL THEN COALESCE(EXCLUDED.last_name, guests.last_name) ELSE guests.last_name END,
           email = COALESCE(EXCLUDED.email, guests.email),
           phone = COALESCE(EXCLUDED.phone, guests.phone),
           avatar = COALESCE(EXCLUDED.avatar, guests.avatar),
           last_sign_in_at = now(),
           sign_ins = guests.sign_ins + 1
         RETURNING *, (xmax = 0) AS created`,
        [newReference(), p.userId, p.ids, p.username, p.name, p.firstName, p.lastName, p.email, p.phone, p.avatar],
      );
      if (row) return { guest: row, created: !!row.created };
    } catch (err) {
      // A reference already taken (one in a billion): try another.
      if (err.code === "23505" && /reference/.test(err.constraint || "")) continue;
      throw err;
    }
  }
  throw new Error("Couldn't add the guest");
}

const getGuest = (id) => q1(`SELECT * FROM guests WHERE id = $1`, [id]);

/**
 * The guest's name: the one they gave for their pass (title, first and last name, as the Expo's
 * ticket holder), else their KingsChat name, else @username.
 */
function guestName(g) {
  if (!detailsNeeded(g)) return [g.title, g.first_name, g.last_name].map((v) => v.trim()).join(" ");
  return g.name || [g.first_name, g.last_name].filter(Boolean).join(" ") || (g.username ? `@${g.username}` : "Esteemed guest");
}

/** The guest's KingsChat message once their pass is issued, laid out like the LoveWorld Expo's pass message. */
function passMessage(g) {
  return [
    `🎟️ Your pass to ${EVENT.name}: ${EVENT.title} is confirmed!`,
    "",
    `Reference: ${g.reference}`,
    `Date: ${EVENT.dateLabel}`,
    `Ticket holder: ${guestName(g)}`,
    "",
    g.email
      ? `Your ticket is on KingsPass, issued to ${g.email} and linked to this KingsChat account.`
      : "Your ticket is on KingsPass, linked to this KingsChat account.",
    SITE_URL ? `Your pass: ${SITE_URL}/pass` : null,
  ].filter((l) => l != null).join("\n");
}

/* ---------------------------------------------------------------------------
 * KingsPass
 * ------------------------------------------------------------------------- */

/** KingsPass's reason for refusing: its message, its field errors ("email: …"), or the answer itself. */
function kingsPassReason(json, raw) {
  if (isObj(json)) {
    for (const v of [json.message, json.msg, json.error]) if (typeof v === "string" && v.trim()) return v.trim();
    const fields = [json.msg, json.errors, json.messages, json.message].find(isObj);
    if (fields) return Object.entries(fields).map(([k, v]) => `${k}: ${[].concat(v).join(" ")}`).join("; ");
  }
  return String(raw || "").slice(0, 200);
}

/** The first non-empty value under any of these keys, in the answer or its attendee/data/ticket. */
function findIn(json, keys) {
  const places = isObj(json) ? [json.attendee, json.data, json.ticket, json].filter(isObj) : [];
  for (const place of places) for (const k of keys) {
    const v = place[k];
    if (v != null && v !== "" && (typeof v === "string" || typeof v === "number")) return String(v);
  }
  return null;
}

/** One attendeewithkcuserid call, sent as a plain form with only the event token (as KingsPass's own scripts do). */
async function postKingsPassAttendee(g, fields, label) {
  let resp;
  try {
    resp = await fetch(`${KINGSPASS_URL}/api/public/attendeewithkcuserid`, {
      method: "POST",
      headers: { "X-EVENT-TOKEN": KINGSPASS_EVENT_TOKEN },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(KINGSPASS_TIMEOUT_MS),
    });
  } catch (err) {
    return { status: "failed", error: `KingsPass unreachable: ${err.message}`, response: null, httpStatus: 0 };
  }
  const raw = await resp.text().catch(() => "");
  let json;
  try { json = JSON.parse(raw); } catch { json = raw.slice(0, 2000); }
  console.log(`[midnightparty] KingsPass attendee (${g.reference}${label ? `, ${label}` : ""}) ← ${resp.status} ${raw.slice(0, 300)}`);
  const refused = !resp.ok || (isObj(json) && (json.success === false || json.status === false || json.error === true));
  if (refused) {
    const why = kingsPassReason(json, raw);
    // Already on the event's list (from an earlier sign-in, or added by the team): the pass is there.
    if (/already\s+(registered|exists|added)/i.test(why)) return { status: "issued", attendeeId: null, code: null, response: json, already: true };
    return { status: "failed", error: `${resp.status} ${why}`.trim(), response: json, httpStatus: resp.status };
  }
  return {
    status: "issued",
    attendeeId: findIn(json, ["id", "attendee_id", "attendeeId"]),
    code: findIn(json, ["code", "ticket_code", "ticketCode", "reference", "ref", "short", "serial", "qr_code", "qrcode"]),
    response: json,
  };
}

/**
 * Adds the guest to the event on KingsPass, linked to their KingsChat account
 * (POST /api/public/attendeewithkcuserid): { status: "issued", attendeeId, code, response, already? }
 * or { status: "failed", error, response }. Already on the list counts as issued.
 *
 * KingsPass has answered a bare 500 (no reason, nobody added) to a guest's KingsChat phone or email,
 * so on a 500 it's asked again without the phone, then without the email too: the pass is linked to
 * the KingsChat account either way. Any other refusal is final.
 */
async function addKingsPassAttendee(g) {
  if (!KINGSPASS_EVENT_TOKEN) return { status: "failed", error: "MIDNIGHTPARTY_KINGSPASS_EVENT_TOKEN isn't set", response: null };
  // The title and names the guest gave, whole, as the Expo sends them. (The pass waits for them, so
  // the fallbacks are only for a row from before guests were asked: KingsPass needs every one.)
  const fields = {
    title: g.title?.trim() || "Esteemed",
    firstname: g.first_name?.trim() || g.username?.trim() || "Esteemed",
    lastname: g.last_name?.trim() || "Guest",
    email: g.email || "",
    phone_number: g.phone || "",
    ticket_id: KINGSPASS_TICKET_ID,
    kcuserid: g.kc_user_id,
  };
  const tries = [[null, fields]];
  if (fields.phone_number) tries.push(["without phone", { ...fields, phone_number: "" }]);
  if (fields.email) tries.push([fields.phone_number ? "without phone or email" : "without email", { ...fields, phone_number: "", email: "" }]);
  let r;
  for (const [label, f] of tries) {
    r = await postKingsPassAttendee(g, f, label);
    if (r.status === "issued" || r.httpStatus < 500) break;
  }
  delete r.httpStatus;
  return r;
}

/**
 * Issues the guest's pass on KingsPass if it isn't out yet and they've given their title and name,
 * holding their row while it does, so it goes out once (a second call waits, then finds it issued).
 * Once it is out, the KingsChat message follows in the background. Safe to call again and at the
 * same time; returns the guest's row.
 */
async function ensurePass(id) {
  const client = await pool.connect();
  let g;
  try {
    await client.query("BEGIN");
    g = (await client.query(`SELECT * FROM guests WHERE id = $1 FOR UPDATE`, [id])).rows[0] || null;
    // Not until the guest has given the name it's issued in.
    if (g && g.pass_status !== "issued" && !detailsNeeded(g)) {
      const r = await addKingsPassAttendee(g);
      const response = JSON.stringify(r.response ?? null);
      if (r.status === "issued") {
        g = (await client.query(
          `UPDATE guests SET pass_status = 'issued', pass_ticket_id = $2, pass_attendee_id = $3, pass_code = $4, pass_response = $5,
             pass_error = NULL, pass_attempts = pass_attempts + 1, pass_issued_at = now() WHERE id = $1 RETURNING *`,
          [id, KINGSPASS_TICKET_ID, r.attendeeId, r.code, response])).rows[0];
        console.log(`[midnightparty] ${g.reference}: pass issued on KingsPass${r.already ? " (already on the list)" : ""}`);
      } else {
        console.error(`[midnightparty] ${g.reference}: KingsPass refused: ${r.error}`);
        g = (await client.query(
          `UPDATE guests SET pass_status = 'failed', pass_ticket_id = $2, pass_error = $3, pass_response = $4, pass_attempts = pass_attempts + 1
             WHERE id = $1 RETURNING *`,
          [id, KINGSPASS_TICKET_ID, r.error, response])).rows[0];
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  if (g?.pass_status === "issued" && (g.message_status === "pending" || g.message_status === "failed")) messageLater(g.id);
  return g;
}

/**
 * The KingsChat message, sent once: the row is claimed ('sending') first, so two calls can't both
 * send. One that failed is tried again the next time the guest signs in or opens their pass.
 */
async function sendPassMessage(id) {
  const g = await q1(
    `UPDATE guests SET message_status = 'sending', message_error = NULL
     WHERE id = $1 AND pass_status = 'issued' AND message_status IN ('pending', 'failed') RETURNING *`, [id]);
  if (!g) return;
  const result = await sendKcMessage(g.kc_user_id, passMessage(g), `(${g.reference})`)
    .catch((err) => ({ ok: false, error: err.message }));
  const status = result.ok ? "sent" : result.skipped ? "skipped" : "failed";
  if (!result.ok) console[status === "failed" ? "error" : "log"](`[midnightparty] ${g.reference}: message ${status}: ${result.error}`);
  await q(
    `UPDATE guests SET message_status = $2, message_id = $3, message_error = $4, message_sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1`,
    [id, status, result.ok ? result.messageId : null, result.ok ? null : result.error]);
}

/** In the background: the answer to the guest doesn't wait for KingsChat. */
function messageLater(id) {
  setImmediate(() => {
    sendPassMessage(id).catch((err) => console.error(`[midnightparty] message (${id}) failed:`, err.message));
  });
}

/** In the background, straight after a sign-in: the pass, then the message. */
function passLater(id) {
  setImmediate(() => {
    ensurePass(id).catch((err) => console.error(`[midnightparty] pass (${id}) failed:`, err.message));
  });
}

/* ---------------------------------------------------------------------------
 * Routes
 * ------------------------------------------------------------------------- */

module.exports = function midnightPartyRoutes() {
  const router = Router();

  router.use("/midnightparty", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });
  router.use("/midnightparty", asyncHandler(async (_req, _res, next) => { await ensureSchema(); next(); }));
  const app = [requireAppKey];
  const guest = [requireAppKey, requireGuest];

  router.get("/midnightparty/ping", asyncHandler(async (_req, res) => {
    const row = await q1(`SELECT count(*)::int AS guests FROM guests`);
    ok(res, { message: "midnight party api alive", guests: row?.guests ?? 0 });
  }));

  router.get("/midnightparty/config", ...app, (_req, res) => {
    ok(res, {
      kingschat: { clientId: KC_CLIENT_ID, loginUrl: KC_LOGIN_URL, redirectUri: SITE_URL ? `${SITE_URL}/auth/kingschat/callback` : null },
      event: { ...EVENT, kingsPassTicketId: KINGSPASS_TICKET_ID },
      messages: messagesOn(),
    });
  });

  /* ---- sign-in ---------------------------------------------------------- */

  // { code } (KingsChat's one-time sign-in code) or { accessToken } (a KingsChat token) →
  // { accessToken, expiresIn, guest, created }. A guest who has given their title and name gets their
  // pass straight after, in the background; otherwise guest.detailsNeeded says to ask for them.
  router.post("/midnightparty/auth/kingschat", ...app, asyncHandler(async (req, res) => {
    const code = clean(req.body?.code || req.body?.authCode, 4096);
    let kcToken = clean(req.body?.accessToken, 4096);
    if (!code && !kcToken) return fail(res, 400, "missing_code", "Provide `code` from KingsChat, or an `accessToken`.");
    if (!kcToken) {
      kcToken = await exchangeKcCode(code);
      if (!kcToken) return fail(res, 502, "kc_exchange_failed", "Could not exchange the KingsChat code.");
    }
    const profile = await fetchKcProfile(kcToken);
    if (!profile) return fail(res, 502, "kc_profile_failed", "Could not read your KingsChat profile.");
    const { guest: g, created } = await upsertGuest(profile);
    console.log(`[midnightparty] ${g.reference}${g.username ? ` (@${g.username})` : ""} signed in${created ? " for the first time" : ""}`);
    const settled = g.pass_status === "issued" && ["sent", "skipped", "sending"].includes(g.message_status);
    if (!settled && !detailsNeeded(g)) passLater(g.id);
    const accessToken = await signAccess({ sub: String(g.id), ref: g.reference });
    ok(res, { accessToken, expiresIn: ACCESS_TTL, guest: shapeGuest(g), created });
  }));

  /* ---- the guest -------------------------------------------------------- */

  router.get("/midnightparty/me", ...guest, asyncHandler(async (req, res) => {
    ok(res, { guest: shapeGuest(await getGuest(req.guestId)) });
  }));

  // The name the pass is issued in, as the Expo's profile asks for it: { title, firstName, lastName },
  // all three. The pass then goes out in the background (POST /pass waits for it). Once the pass is
  // issued the name is the one on KingsPass, so it can't be changed here: 409 pass_issued.
  router.patch("/midnightparty/me", ...guest, asyncHandler(async (req, res) => {
    const b = req.body || {};
    const title = clean(b.title, 40);
    const firstName = clean(b.firstName, 80);
    const lastName = clean(b.lastName, 80);
    if (!title || !firstName || !lastName) return fail(res, 400, "missing_details", "Give your title, first name and last name.");
    const g = await q1(
      `UPDATE guests SET title = $2, first_name = $3, last_name = $4 WHERE id = $1 AND pass_status <> 'issued' RETURNING *`,
      [req.guestId, title, firstName, lastName]);
    if (!g) return fail(res, 409, "pass_issued", "Your pass is already issued in your name.");
    passLater(g.id);
    ok(res, { guest: shapeGuest(g) });
  }));

  // Which invitation link the guest registered by: { link: "main" | "gec-lec" } → { guest }. The site
  // sends it the first time the guest opens their pass. Only the first is kept: after that the link
  // never changes, whichever link the guest signs in by later.
  router.put("/midnightparty/me/link", ...guest, asyncHandler(async (req, res) => {
    const link = clean(req.body?.link, 20);
    if (!SIGNUP_LINKS.includes(link)) return fail(res, 400, "invalid_link", `link is one of: ${SIGNUP_LINKS.join(", ")}.`);
    const recorded = await q1(
      `UPDATE guests SET signup_link = $2, signup_link_at = now() WHERE id = $1 AND signup_link_at IS NULL RETURNING *`,
      [req.guestId, link]);
    if (recorded) console.log(`[midnightparty] ${recorded.reference}: registered by the ${link} link`);
    ok(res, { guest: shapeGuest(recorded || (await getGuest(req.guestId))) });
  }));

  // Issues the pass if it isn't out yet (waits for one already going out), then answers with the
  // guest. A pass KingsPass refused is tried again; passError says why it was refused. Before the
  // guest has given their title and name, nothing is issued (guest.detailsNeeded).
  router.post("/midnightparty/pass", ...guest, asyncHandler(async (req, res) => {
    ok(res, { guest: shapeGuest(await ensurePass(req.guestId)) });
  }));

  return router;
};

module.exports.pool = pool;
module.exports.passMessage = passMessage;
module.exports.detailsNeeded = detailsNeeded;
