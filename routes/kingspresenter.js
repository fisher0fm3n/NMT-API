// routes/kingspresenter.js
// KingsPresenter: church presentation software (desktop) and KingsPresenter Remote
// (phones that run the church screens through a relay). This is their account service.
//
// Model
//   users            KingsChat identity
//   devices          the computers and phones an account signs in on
//   refresh_tokens   one per signed-in device (hashed; used once, then replaced)
//   documents        the account's library (songs, services, slides…), synced between computers
//   media_objects    the library's media files, by content hash
//   relays           the relay servers phones and church computers meet at
//   remote_sessions  a church computer's Remote sessions, as its relay reports them
//   remote_joins     the phones that joined them
//   signin_tickets   one-time tickets from the callback page, for the app to collect its tokens
//   installs         every copy of the desktop app that has asked whether it may run (its version,
//                    computer, last account, and whether the administrator disabled it)
//   recording_summaries  a recording's summary, written by the AI from its transcript (kept by recording)
//   releases         KingsPresenter's installers, one per version and platform, for updates
//   settings         this service's own values (the token signing key when none is set)
//
// Auth: POST /kp/auth/kingschat exchanges a KingsChat authCode for an access token
// (a short-lived HS256 JWT the relay can check) and a refresh token. Every other call
// sends `Authorization: Bearer <accessToken>`, plus `x-api-key` when KP_API_KEY is set;
// checking for updates and downloading them needs the app key only (no sign-in).
//
// The database (default name `kingspresenter`) and its tables are created on first use.

const { Router } = require("express");
const express = require("express");
const { Pool, Client } = require("pg");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");

// The API's own .env (beside server.js), wherever pm2 was started from: dotenv's default is
// the working folder, which pm2 does not set. Values already set are kept.
const ENV_FILE = path.join(__dirname, "..", ".env");
// KP_SKIP_ENV_FILE: the environment only (tests, so they never reach the real database).
if (!process.env.KP_SKIP_ENV_FILE) {
  try { require("dotenv").config({ path: ENV_FILE, quiet: true }); } catch { /* no dotenv: the environment only */ }
}

/* ---------------------------------------------------------------------------
 * ENV
 * ------------------------------------------------------------------------- */

const env = (...names) => names.map((n) => process.env[n]).find((v) => v != null && v !== "");

// Unset: no app key is asked for (KingsPresenter's apps send it when they have one).
const KP_API_KEY = env("KP_API_KEY") || "";

// KingsChat: the same client as NMM reporting (KP_* to give KingsPresenter its own).
const KC_CLIENT_ID = env("KP_KC_CLIENT_ID", "NMM_KC_CLIENT_ID") || "";
// Set when KingsChat's registration of the app came with a client secret (sent with the code).
const KC_CLIENT_SECRET = env("KP_KC_CLIENT_SECRET") || "";
// Clients used before KP_KC_CLIENT_ID (comma separated): codes from copies of the apps built
// with one of them still sign in, until those copies are updated.
const KC_LEGACY_CLIENT_IDS = (env("KP_KC_LEGACY_CLIENT_IDS") || "").split(",").map((s) => s.trim()).filter((s) => s && s !== KC_CLIENT_ID);
// A sign-in finished on this API's own callback page is handed to the desktop app as a
// one-time ticket (kingspresenter://auth?ticket=…), good for this long.
const TICKET_SECONDS = 300;
// The api-key of the KingsChat project KC_CLIENT_ID belongs to: KingsChat asks for it to read
// a profile, and refuses anyone who signed in through another project's client.
const KC_API_KEY = env("KP_KC_API_KEY", "NMM_KC_API_KEY") || "";
const KC_TOKEN_URL = env("KP_KC_TOKEN_URL") || "https://connect.kingsch.at/developer/api/oauth2/token";
const KC_PROFILE_URL = env("KP_KC_PROFILE_URL") || "https://connect.kingsch.at/developer/api/user/profile";
const KC_LOGIN_URL = "https://accounts.kingschat.online/log-in";
const SITE_URL = (env("KP_SITE_URL", "NMM_SITE_URL") || "").replace(/\/+$/, "");
// The KingsPresenter website, whose admin page signs in with KingsChat: a sign-in begun with
// ?for=admin on the callback goes back to <KP_ADMIN_SITE_URL>/admin/auth/kingschat with a
// one-time ticket, which that site's server swaps for who signed in (POST /kp/auth/identify).
// The site decides who is an administrator. Unset: no sign-in goes to a website.
const ADMIN_SITE_URL = (env("KP_ADMIN_SITE_URL") || "").replace(/\/+$/, "");
// Marks a ticket made for the admin website: it names who signed in, and gives no tokens.
const ADMIN_TICKET = "for:admin";

const ACCESS_TTL = Number(env("KP_ACCESS_TTL_SECONDS") || 3600);
// How many devices (computers and phones) one account may be signed in on at once; 0: no
// limit. Read when asked, so a change takes effect without a restart (and tests can set it).
const maxDevices = () => Math.max(0, Number(env("KP_MAX_DEVICES") || 0) || 0);
// The administrator's key (x-admin-key) for /kp/admin/*: who may use KingsPresenter, and the
// oldest version allowed. Unset: no admin routes. Read when asked (tests set it).
const adminKey = () => env("KP_ADMIN_KEY") || "";
// Cloud listening (speech recognised online) each account may use a month, in minutes, unless
// the administrator set its own for an account. Read when asked, like the device limit.
const cloudMinutes = () => { const v = Number(env("KP_CLOUD_MINUTES")); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 120; };
// The most one report of cloud listening may add: a computer that was offline reports what
// it used since, in one go; anything more is not real use.
const MAX_CLOUD_REPORT_SECONDS = 6 * 60 * 60;
// The speech service behind Cloud listening (Deepgram). Its key stays on this server: the apps
// are given a token that lasts just long enough to open one stream (POST /kp/listening/token),
// and only while the account has time left. Read when asked (tests set them).
const deepgramKey = () => env("KP_DEEPGRAM_API_KEY", "DEEPGRAM_API_KEY") || "";
const deepgramUrl = () => (env("KP_DEEPGRAM_URL") || "https://api.deepgram.com").replace(/\/+$/, "");
const deepgramTokenSeconds = () => Math.min(3600, Math.max(5, Number(env("KP_DEEPGRAM_TOKEN_SECONDS")) || 30));
// Streams one account may open in an hour: far more than a service needs, few enough that
// tokens cannot be farmed.
const cloudTokensPerHour = () => Math.max(1, Number(env("KP_CLOUD_TOKENS_PER_HOUR")) || 60);
const DISABLED_TEXT = "This copy of KingsPresenter has been disabled. Contact your KingsPresenter administrator.";
const REFRESH_DAYS = Number(env("KP_REFRESH_DAYS") || 90);
// Outside the project folder: pm2 restarts the API when a file in it changes.
const MEDIA_DIR = path.resolve(env("KP_MEDIA_DIR") || path.join(os.homedir(), "kingspresenter-media"));
const MAX_MEDIA = `${Number(env("KP_MAX_MEDIA_MB") || 2048)}mb`;
// Relays report their sessions with this key (unset: they cannot report).
const RELAY_KEY = env("KP_RELAY_KEY") || "";
// A relay to offer when the relays table has none yet, e.g. wss://relay.example.org.
const DEFAULT_RELAY = env("KP_RELAY_URL") || "";
// Recordings' summaries: written by the API's OpenAI client (server.js) with this model; a
// transcript longer than this (characters) is refused rather than sent.
const SUMMARY_MODEL = env("KP_SUMMARY_MODEL") || "gpt-4.1-mini";
const SUMMARY_MAX_CHARS = Number(env("KP_SUMMARY_MAX_CHARS") || 600000);
// Updates: the installers (outside the project: pm2 restarts on changes inside it), the key the
// build uploads them with (unset: no uploads), the largest installer, and this API's public
// address up to the mount point (e.g. https://nmt.loveworldapis.com/api) for the file links.
const RELEASES_DIR = path.resolve(env("KP_RELEASES_DIR") || path.join(os.homedir(), "kingspresenter-releases"));
const UPLOAD_KEY = env("KP_UPDATE_UPLOAD_KEY") || "";
const MAX_RELEASE = Number(env("KP_MAX_RELEASE_MB") || 1024) * 1024 * 1024;
const PUBLIC_URL = (env("KP_PUBLIC_URL") || "").replace(/\/+$/, "");
const PLATFORMS = new Set(["darwin", "win32"]);
const ARCHES = new Set(["arm64", "x64"]);

// The song catalogue's recordings (a song's full recording and its backing track), kept outside
// the project as the installers are, and the largest one taken.
const SONG_AUDIO_DIR = path.resolve(env("KP_SONG_AUDIO_DIR") || path.join(os.homedir(), "kingspresenter-song-audio"));
const MAX_SONG_AUDIO = Number(env("KP_MAX_SONG_AUDIO_MB") || 80) * 1024 * 1024;
const RECORDING_KINDS = new Set(["full", "backing"]);
const AUDIO_TYPES = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac" };

const KINDS = new Set(["services", "songs", "presentations", "media", "templates", "settings"]);

/* ---------------------------------------------------------------------------
 * DB
 * ------------------------------------------------------------------------- */

const DB_NAME = env("KP_DB_NAME") || "kingspresenter";

/**
 * Where the database is: KINGSPRESENTER_DATABASE_URL (KingsPresenter's own, as NMM reporting
 * has NMM_DATABASE_URL; KP_DATABASE_URL the same), else KingsPresenter's own fields
 * (KP_DB_*), else NMM reporting's Postgres server (NMM_DATABASE_URL, NMM_DB_*), else
 * PCO_FN's, those with the database `kingspresenter` on it.
 */
function dbConfigFrom(e) {
  const pick = (...names) => names.map((n) => e[n]).find((v) => v != null && v !== "");
  const own = pick("KINGSPRESENTER_DATABASE_URL", "KP_DATABASE_URL");
  if (own) return { connectionString: own };
  if (pick("NMM_DATABASE_URL")) {
    const u = new URL(pick("NMM_DATABASE_URL"));
    u.pathname = `/${pick("KP_DB_NAME") || "kingspresenter"}`;
    return { connectionString: u.toString() };
  }
  return {
    user: pick("KP_DB_USER", "NMM_DB_USER", "PCO_FN_DB_USER") || "postgres",
    host: pick("KP_DB_HOST", "NMM_DB_HOST", "PCO_FN_DB_HOST"),
    database: pick("KP_DB_NAME") || "kingspresenter",
    password: pick("KP_DB_PASSWORD", "NMM_DB_PASSWORD", "PCO_FN_DB_PASSWORD"),
    port: Number(pick("KP_DB_PORT", "NMM_DB_PORT", "PCO_FN_DB_PORT") || 5432),
  };
}
const poolConfig = dbConfigFrom(process.env);
// No password anywhere: say so, rather than Postgres's "client password must be a string".
const DB_MISSING = !poolConfig.connectionString && typeof poolConfig.password !== "string"
  ? "The KingsPresenter database is not set up on this server: add KINGSPRESENTER_DATABASE_URL to its .env (postgres://user:password@host:5432/kingspresenter)."
  : "";
if (DB_MISSING) {
  const found = fs.existsSync(ENV_FILE) ? "it is there, without KINGSPRESENTER_DATABASE_URL" : "there is no such file";
  console.error(`[kp] ${DB_MISSING} Looked in ${ENV_FILE}: ${found}.`);
}
const pool = new Pool({ ...poolConfig, max: Number(env("KP_DB_POOL_SIZE") || 10) });
pool.on("error", (err) => console.error("[kp] idle pg client error:", err.message));

const q = async (text, params = []) => (await pool.query(text, params)).rows;
const q1 = async (text, params = []) => (await q(text, params))[0] || null;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY,
    kc_id TEXT UNIQUE,
    kc_username TEXT,
    kc_name TEXT,
    kc_avatar TEXT,
    email TEXT,
    phone TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS users_kc_username ON users (lower(kc_username));

  CREATE TABLE IF NOT EXISTS devices (
    id UUID PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'desktop',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id);

  CREATE TABLE IF NOT EXISTS refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id UUID REFERENCES devices(id) ON DELETE CASCADE,
    user_agent TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS refresh_tokens_user ON refresh_tokens (user_id);

  ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_reason TEXT;
  -- The account's own monthly cloud listening, in minutes (NULL: KP_CLOUD_MINUTES).
  ALTER TABLE users ADD COLUMN IF NOT EXISTS cloud_minutes INTEGER;

  CREATE TABLE IF NOT EXISTS installs (
    id UUID PRIMARY KEY,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    arch TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '',
    first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
    disabled_at TIMESTAMPTZ,
    disabled_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS installs_user ON installs (user_id);

  CREATE TABLE IF NOT EXISTS signin_tickets (
    ticket_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    page_token_hash TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS documents (
    seq BIGSERIAL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    deleted_at TIMESTAMPTZ,
    PRIMARY KEY (user_id, kind, id)
  );
  CREATE INDEX IF NOT EXISTS documents_user_seq ON documents (user_id, seq);

  CREATE TABLE IF NOT EXISTS media_objects (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    mime TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, sha256)
  );

  CREATE TABLE IF NOT EXISTS relays (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    region TEXT NOT NULL DEFAULT '',
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ
  );

  CREATE TABLE IF NOT EXISTS remote_sessions (
    id TEXT PRIMARY KEY,
    relay_id INTEGER REFERENCES relays(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    name TEXT NOT NULL DEFAULT '',
    opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at TIMESTAMPTZ,
    close_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS remote_sessions_user ON remote_sessions (user_id, opened_at DESC);

  CREATE TABLE IF NOT EXISTS remote_joins (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES remote_sessions(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    name TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT '',
    via TEXT NOT NULL DEFAULT '',
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS remote_joins_session ON remote_joins (session_id, remote_id);

  CREATE TABLE IF NOT EXISTS recording_summaries (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recording_id TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'en',
    transcript_sha256 TEXT NOT NULL,
    summary JSONB NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, recording_id)
  );

  -- Cloud listening used, per account and calendar month (UTC, 'YYYY-MM'), in seconds.
  CREATE TABLE IF NOT EXISTS cloud_usage (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    month TEXT NOT NULL,
    seconds INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month)
  );

  CREATE TABLE IF NOT EXISTS releases (
    id SERIAL PRIMARY KEY,
    version TEXT NOT NULL,
    platform TEXT NOT NULL,
    arch TEXT NOT NULL,
    filename TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    active BOOLEAN NOT NULL DEFAULT true,
    released_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (version, platform, arch)
  );

  -- The song catalogue every copy may download (LoveWorld songs): one row a song, its
  -- KingsPresenter song as doc; rev goes up when its words change, deleted_at takes it down.
  CREATE TABLE IF NOT EXISTS catalogue_songs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    doc JSONB NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS catalogue_songs_updated ON catalogue_songs (updated_at);

  -- A catalogue song's recordings: its full recording and its backing track, one file each in
  -- KP_SONG_AUDIO_DIR. Adding or changing one moves its song's updated_at (not its rev).
  CREATE TABLE IF NOT EXISTS catalogue_recordings (
    song_id TEXT NOT NULL REFERENCES catalogue_songs (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes BIGINT NOT NULL,
    sha256 TEXT NOT NULL,
    duration REAL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (song_id, kind)
  );

  -- Daily devotionals (Rhapsody of Realities): one row a day, its article as doc
  -- (title, opening scripture, paragraphs, prayer, further study, reading plans).
  CREATE TABLE IF NOT EXISTS devotionals (
    publication TEXT NOT NULL DEFAULT 'rhapsody',
    day DATE NOT NULL,
    title TEXT NOT NULL,
    doc JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (publication, day)
  );
  -- The day's photo (its file in KP_MEDIA_DIR/devotionals), kept when the day's words are published again.
  ALTER TABLE devotionals ADD COLUMN IF NOT EXISTS image_sha TEXT;
  ALTER TABLE devotionals ADD COLUMN IF NOT EXISTS image_bytes INTEGER;

  -- What people tell us from the apps (Help → Send feedback): an idea, a problem, or something
  -- they like, with the copy's details when they chose to send them. Kept when the account goes.
  CREATE TABLE IF NOT EXISTS feedback (
    id SERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    install_id UUID,
    app TEXT NOT NULL DEFAULT 'desktop',
    version TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    details JSONB NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'new',
    note TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS feedback_created ON feedback (created_at DESC);

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

// The database itself, then its tables: once, on the first call (again after a failure).
let schemaReady = null;
async function createDatabase() {
  const admin = new Client(
    poolConfig.connectionString
      ? { connectionString: poolConfig.connectionString.replace(/\/[^/?]+(\?|$)/, "/postgres$1") }
      : { ...poolConfig, database: "postgres" },
  );
  await admin.connect();
  try {
    const name = poolConfig.connectionString ? new URL(poolConfig.connectionString).pathname.slice(1) : DB_NAME;
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error("KingsPresenter database name must be lowercase letters, digits and _");
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!exists.rowCount) await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end().catch(() => {});
  }
}
function ensureSchema() {
  if (DB_MISSING) return Promise.reject(Object.assign(new Error(DB_MISSING), { statusCode: 503 }));
  if (!schemaReady) {
    schemaReady = (async () => {
      try {
        await pool.query("SELECT 1");
      } catch (err) {
        if (err.code !== "3D000") throw err; // 3D000: no such database
        await createDatabase();
      }
      await pool.query(SCHEMA);
      if (DEFAULT_RELAY) {
        await q(`INSERT INTO relays (name, url) SELECT 'KingsPresenter', $1 WHERE NOT EXISTS (SELECT 1 FROM relays)`, [DEFAULT_RELAY]);
      }
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const ok = (res, payload = {}) => res.json({ status: true, ...payload });
const fail = (res, http, error, message) => res.status(http).json({ status: false, error, message });
const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
const clean = (v, max = 4000) => String(v ?? "").trim().slice(0, max);
const PUBLICATIONS = new Set(["rhapsody"]);
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
/** What is wrong with a devotional day ({ date, title, scripture?, body: [paragraphs], prayer?, … }), or "". */
function dayProblem(d) {
  if (!d || typeof d !== "object") return "not a day";
  if (!isDay(d.date)) return "date: YYYY-MM-DD";
  if (!clean(d.title, 300)) return "no title";
  if (!Array.isArray(d.body) || !d.body.length || !d.body.every((p) => typeof p === "string")) return "body: its paragraphs";
  if (JSON.stringify(d).length > 60000) return "too long";
  return "";
}
// The day as Postgres writes it (a JS Date would be the server's local midnight: a day early in UTC).
const shapeDay = (r) => ({ ...r.doc, date: r.day_text, publication: r.publication, updatedAt: r.updated_at, ...(r.image_sha ? { image: { sha256: r.image_sha, bytes: r.image_bytes } } : {}) });
const MAX_DEVOTIONAL_IMAGE = 4 * 1024 * 1024;
const devotionalImage = (publication, date) => path.join(MEDIA_DIR, "devotionals", `${publication}-${date}.jpg`);

/** What is wrong with a catalogue song (a KingsPresenter song: id, title, sections of lines), or "". */
// A song's recordings as the catalogue lists them ({ full: { bytes, sha256, duration } }), in SQL
// for a row of catalogue_songs called s; null with none.
const RECORDINGS_OF = `(SELECT json_object_agg(r.kind, json_build_object('bytes', r.bytes, 'sha256', r.sha256, 'duration', r.duration))
  FROM catalogue_recordings r WHERE r.song_id = s.id)`;
const shapeRecording = (r) => ({ songId: r.song_id, kind: r.kind, filename: r.filename, mime: r.mime, bytes: Number(r.bytes), sha256: r.sha256, duration: r.duration, updatedAt: r.updated_at });

function songProblem(s) {
  if (!s || typeof s !== "object") return "not a song";
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(String(s.id || ""))) return "id: lowercase letters, digits and dashes";
  if (!clean(s.title, 200)) return "no title";
  if (!Array.isArray(s.sections) || !s.sections.length) return "no sections";
  if (!s.sections.every((x) => x && typeof x.label === "string" && Array.isArray(x.lines) && x.lines.every((l) => typeof l === "string"))) return "sections need a label and lines";
  if (s.order && !(Array.isArray(s.order) && s.order.every((l) => typeof l === "string"))) return "order: section labels";
  if (JSON.stringify(s).length > 100000) return "too long";
  return "";
}
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ""));
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/* ---------------------------------------------------------------------------
 * Tokens
 * ------------------------------------------------------------------------- */

// The signing key: KP_TOKEN_SECRET, or one made once and kept in `settings`.
let secretPromise = null;
function tokenSecret() {
  if (env("KP_TOKEN_SECRET")) return Promise.resolve(env("KP_TOKEN_SECRET"));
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

/* ---------------------------------------------------------------------------
 * Recording summaries (the AI)
 * ------------------------------------------------------------------------- */

// What the AI is told (KingsPresenter's docs/recording-ai/prompt.md, kept in step with it).
const SUMMARY_PROMPT = `You summarise the transcript of a recording made in church: a sermon, a teaching, a meeting.

The transcript is the recording's audio as live speech recognition wrote it, line by line. Each line
has t, the seconds from the start of the recording. Expect recognition errors: misheard words
("Mac 16 verse 15" for Mark 16:15, "the book of Divisions" for Ephesians), missing punctuation,
repeated words. language is the language spoken (English when absent).

Return one JSON object that follows the schema, and nothing else.

What to produce
- title: what the recording was about, in a few words.
- summary.short: one sentence. summary.full: two or three short paragraphs.
- keyPoints: the main points made, in order (at most eight), each with the time it was made and the
  scriptures it rests on.
- scriptures: every passage mentioned, read or quoted, once each, in the order first mentioned:
  reference in English book names ("1 John 4:9", "Ephesians 3:17-19"); bookId as a USFM code
  (GEN ... REV, 1JN, 2CO); chapter, verse, verseEnd (null for a single verse; verse is null for a
  whole chapter); mentions (each time it came up: its time and the words as heard); a note when the
  reference had to be worked out (misheard, or quoted without a reference).
- decisions: what was agreed. actionItems: who is to do what, by when. openQuestions: what was
  left for later. Empty lists when there were none (a sermon).
- speakers: only names actually said; null for someone not named. themes: three to six.

Rules
1. Never invent. Every point, decision, task, name, date and scripture must come from the
   transcript. When something is unclear, leave it out or say so in a note.
2. A scripture counts when a reference is said, or when its words are read or quoted closely enough
   to be sure which verse it is. Check each one against the words read nearby: "Mac 16 verse 15"
   followed by "go ye into all the world and preach the gospel" is Mark 16:15.
3. Times: t in seconds exactly as in the transcript line where it happened; time as m:ss (h:mm:ss
   over an hour).
4. Write in the recording's language; scripture references always use English book names so the
   app can read them.
5. Keep it short: the whole summary should take two minutes to read.`;

// The shape of the answer (docs/recording-ai/response.schema.json), given to the model as its output format.
const moment = { t: { type: "number" }, time: { type: "string" } };
const SUMMARY_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["version", "language", "title", "summary", "keyPoints", "scriptures", "decisions", "actionItems", "openQuestions", "speakers", "themes"],
  properties: {
    version: { type: "integer" },
    language: { type: "string" },
    title: { type: "string" },
    summary: { type: "object", additionalProperties: false, required: ["short", "full"], properties: { short: { type: "string" }, full: { type: "string" } } },
    keyPoints: { type: "array", maxItems: 8, items: { type: "object", additionalProperties: false, required: ["point", "t", "time", "scriptures"], properties: { point: { type: "string" }, ...moment, scriptures: { type: "array", items: { type: "string" } } } } },
    scriptures: { type: "array", items: { type: "object", additionalProperties: false, required: ["reference", "bookId", "chapter", "verse", "verseEnd", "mentions"],
      properties: { reference: { type: "string" }, bookId: { type: "string" }, chapter: { type: "integer" }, verse: { type: ["integer", "null"] }, verseEnd: { type: ["integer", "null"] },
        mentions: { type: "array", items: { type: "object", additionalProperties: false, required: ["t", "time", "said"], properties: { ...moment, said: { type: "string" } } } }, note: { type: "string" } } } },
    decisions: { type: "array", items: { type: "object", additionalProperties: false, required: ["decision", "t", "time"], properties: { decision: { type: "string" }, ...moment } } },
    actionItems: { type: "array", items: { type: "object", additionalProperties: false, required: ["task", "owner", "due", "t", "time"], properties: { task: { type: "string" }, owner: { type: ["string", "null"] }, due: { type: ["string", "null"] }, ...moment } } },
    openQuestions: { type: "array", items: { type: "object", additionalProperties: false, required: ["question", "t", "time"], properties: { question: { type: "string" }, ...moment } } },
    speakers: { type: "array", items: { type: "object", additionalProperties: false, required: ["name", "role"], properties: { name: { type: ["string", "null"] }, role: { type: "string" } } } },
    themes: { type: "array", maxItems: 6, items: { type: "string" } },
  },
};

/** The transcript as posted, checked: [{ t, text }] or a reason it is not one. */
function readTranscript(body) {
  const lines = Array.isArray(body?.transcript) ? body.transcript : null;
  if (!lines || !lines.length) return { error: "The body needs a transcript: a list of { t, text } lines." };
  const transcript = [];
  let chars = 0;
  for (const l of lines) {
    const t = Number(l?.t);
    const text = clean(l?.text, 20000);
    if (!Number.isFinite(t) || t < 0) return { error: "Every transcript line needs t, its seconds from the start." };
    if (!text) continue;
    chars += String(l.text).length;
    transcript.push({ t: Math.round(t * 10) / 10, text });
  }
  if (!transcript.length) return { error: "The transcript has no words in it." };
  if (chars > SUMMARY_MAX_CHARS) return { tooLong: true, error: `The transcript is too long for one summary (${chars} characters; up to ${SUMMARY_MAX_CHARS}).` };
  return { transcript, language: /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(String(body.language || "")) ? String(body.language).slice(0, 2).toLowerCase() : "en" };
}

/** The model's answer, checked and tidied into the summary's shape (missing lists become empty). */
function shapeSummary(raw, language) {
  const a = raw && typeof raw === "object" ? raw : {};
  const str = (v, max = 4000) => clean(v, max);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const intOrNull = (v) => (v == null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const list = (v) => (Array.isArray(v) ? v : []);
  const summary = a.summary && typeof a.summary === "object" ? a.summary : {};
  const out = {
    version: 1,
    language: str(a.language, 8) || language,
    title: str(a.title, 200),
    summary: { short: str(summary.short, 1000), full: str(summary.full, 8000) },
    keyPoints: list(a.keyPoints).slice(0, 8).map((p) => ({ point: str(p?.point, 600), t: num(p?.t), time: str(p?.time, 12), scriptures: list(p?.scriptures).map((x) => str(x, 60)).filter(Boolean) })).filter((p) => p.point),
    scriptures: list(a.scriptures).map((x) => ({
      reference: str(x?.reference, 80), bookId: str(x?.bookId, 3).toUpperCase(), chapter: Math.max(1, Math.round(num(x?.chapter)) || 1), verse: intOrNull(x?.verse), verseEnd: intOrNull(x?.verseEnd),
      mentions: list(x?.mentions).map((m) => ({ t: num(m?.t), time: str(m?.time, 12), said: str(m?.said, 600) })),
      ...(x?.note ? { note: str(x.note, 400) } : {}),
    })).filter((x) => x.reference && /^[1-3A-Z][A-Z0-9]{2}$/.test(x.bookId)),
    decisions: list(a.decisions).map((d) => ({ decision: str(d?.decision, 600), t: num(d?.t), time: str(d?.time, 12) })).filter((d) => d.decision),
    actionItems: list(a.actionItems).map((x) => ({ task: str(x?.task, 600), owner: x?.owner == null ? null : str(x.owner, 200) || null, due: x?.due == null ? null : str(x.due, 200) || null, t: num(x?.t), time: str(x?.time, 12) })).filter((x) => x.task),
    openQuestions: list(a.openQuestions).map((x) => ({ question: str(x?.question, 600), t: num(x?.t), time: str(x?.time, 12) })).filter((x) => x.question),
    speakers: list(a.speakers).map((x) => ({ name: x?.name == null ? null : str(x.name, 120) || null, role: str(x?.role, 200) })).filter((x) => x.role || x.name),
    themes: list(a.themes).slice(0, 6).map((x) => str(x, 80)).filter(Boolean),
  };
  if (!out.title || !out.summary.full && !out.summary.short) return null;
  return out;
}

/** Asks the model for the summary; throws { statusCode, code } when it cannot. */
async function writeSummary(openai, { recordingId, language, transcript }) {
  let resp;
  try {
    resp = await openai.chat.completions.create({
      model: SUMMARY_MODEL,
      temperature: 0.2,
      response_format: { type: "json_schema", json_schema: { name: "recording_summary", schema: SUMMARY_SCHEMA } },
      messages: [
        { role: "system", content: SUMMARY_PROMPT },
        { role: "user", content: JSON.stringify({ recordingId, language, transcript }) },
      ],
    });
  } catch (err) {
    const busy = err?.status === 429 || err?.status >= 500;
    throw Object.assign(new Error(busy ? "The AI service is busy; try again in a moment." : `The AI could not summarise this recording: ${err?.message || err}`), { statusCode: busy ? 503 : 502, code: busy ? "ai_busy" : "ai_failed" });
  }
  const text = resp?.choices?.[0]?.message?.content;
  let parsed = null;
  try { parsed = JSON.parse(String(text || "").replace(/^```(?:json)?\s*|\s*```$/g, "")); } catch { /* not JSON */ }
  const summary = shapeSummary(parsed, language);
  if (!summary) throw Object.assign(new Error("The AI sent back no summary."), { statusCode: 502, code: "ai_failed" });
  return summary;
}

/* ---------------------------------------------------------------------------
 * Updates
 * ------------------------------------------------------------------------- */

/** Version a is newer than b: "0.2.0" > "0.1.9" (a "v" in front and a "-beta" tail ignored). */
function newer(a, b) {
  const parts = (v) => String(v || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

/** The address an app downloads a release from: KP_PUBLIC_URL, else this request's own host. */
function releaseUrl(req, r) {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host")}${req.baseUrl || ""}`;
  return `${base}/kp/updates/files/${encodeURIComponent(r.version)}/${r.platform}/${r.arch}`;
}
const shapeRelease = (req, r) => ({ version: r.version, platform: r.platform, arch: r.arch, filename: r.filename, size: Number(r.bytes), sha256: r.sha256, notes: r.notes, releasedAt: r.released_at, url: releaseUrl(req, r) });

/* ---------------------------------------------------------------------------
 * Auth
 * ------------------------------------------------------------------------- */

function requireAppKey(req, res, next) {
  if (!KP_API_KEY) return next();
  if ((req.header("x-api-key") || "").trim() !== KP_API_KEY) {
    return fail(res, 401, "unauthorized_api_key", "Invalid or missing x-api-key.");
  }
  next();
}

function bearerToken(req) {
  const m = (req.header("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : (req.header("x-user-token") || "").trim() || null;
}

const USER_SELECT = `SELECT id, kc_id, kc_username, kc_name, kc_avatar, email, phone, created_at FROM users`;
function shapeUser(r) {
  if (!r) return null;
  return {
    id: r.id, kcId: r.kc_id, username: r.kc_username, name: r.kc_name, avatar: r.kc_avatar,
    email: r.email, phone: r.phone, createdAt: r.created_at,
  };
}
const getUserById = async (id) => shapeUser(await q1(`${USER_SELECT} WHERE id = $1`, [id]));

const requireUser = asyncHandler(async (req, res, next) => {
  const token = bearerToken(req);
  if (!token) return fail(res, 401, "no_token", "Sign in to continue.");
  const payload = await verifyAccess(token);
  if (!payload) return fail(res, 401, "invalid_token", "Your session has expired. Sign in again.");
  // A deleted account's sign-in is over at once (its copies refresh, fail, and sign out), not
  // when its access token runs out.
  const account = await q1(`SELECT disabled_at, disabled_reason FROM users WHERE id = $1`, [payload.sub]);
  if (!account) return fail(res, 401, "account_deleted", "This account no longer exists. Sign in again.");
  if (account.disabled_at) return fail(res, 403, "account_disabled", account.disabled_reason || DISABLED_TEXT);
  req.kpUserId = payload.sub;
  req.kpDeviceId = payload.dev || null;
  next();
});

function requireAdmin(req, res, next) {
  const key = adminKey();
  if (!key) return fail(res, 503, "admin_off", "KP_ADMIN_KEY is not set on this server.");
  const given = (req.header("x-admin-key") || "").trim();
  if (!given || !safeEqual(given, key)) return fail(res, 401, "unauthorized_admin_key", "Invalid or missing x-admin-key.");
  next();
}

/** A value kept in the settings table, or "" (the oldest version allowed, its message). */
const setting = async (key) => (await q1(`SELECT value FROM settings WHERE key = $1`, [key]))?.value || "";
const setSetting = (key, value) => (value
  ? q(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, value])
  : q(`DELETE FROM settings WHERE key = $1`, [key]));

const DEVICE_KINDS = new Set(["desktop", "phone", "web"]);

/** A device's tokens: the access token and a new refresh token (its hash stored). */
/** How many of the account's devices hold a live sign-in (a refresh token not yet expired). */
async function signedInCount(userId, { except = null } = {}) {
  const row = await q1(
    `SELECT count(DISTINCT t.device_id)::int AS n FROM refresh_tokens t WHERE t.user_id = $1 AND t.expires_at > now() AND t.device_id IS NOT NULL ${except ? "AND t.device_id <> $2" : ""}`,
    except ? [userId, except] : [userId]);
  return row?.n || 0;
}

/* ---------------------------------------------------------------------------
 * Cloud listening: a monthly allowance per account
 * ------------------------------------------------------------------------- */

/** This calendar month (UTC), as stored: "2026-10". */
const thisMonth = (d = new Date()) => d.toISOString().slice(0, 7);
/** When the allowance starts again: the first of next month, UTC. */
const nextMonthStarts = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();

/** An account's allowance from its row: { cloud_minutes, seconds } (this month's use). */
function shapeCloud(row, month = thisMonth()) {
  const custom = row?.cloud_minutes != null;
  const limitSeconds = (custom ? Number(row.cloud_minutes) : cloudMinutes()) * 60;
  const usedSeconds = Number(row?.seconds) || 0;
  return { month, limitSeconds, usedSeconds, remainingSeconds: Math.max(0, limitSeconds - usedSeconds), custom, resetsAt: nextMonthStarts() };
}

async function cloudAllowance(userId) {
  const month = thisMonth();
  const row = await q1(
    `SELECT u.cloud_minutes, COALESCE(c.seconds, 0) AS seconds FROM users u LEFT JOIN cloud_usage c ON c.user_id = u.id AND c.month = $2 WHERE u.id = $1`,
    [userId, month]);
  return shapeCloud(row, month);
}

async function issue(userId, { deviceId, deviceName, deviceKind, userAgent }) {
  const off = await q1(`SELECT disabled_reason FROM users WHERE id = $1 AND disabled_at IS NOT NULL`, [userId]);
  if (off) throw Object.assign(new Error(off.disabled_reason || DISABLED_TEXT), { statusCode: 403, code: "account_disabled" });
  const user = await getUserById(userId);
  // The device's own id when it has one (and it is not another account's), else a new one.
  let device = isUuid(deviceId) ? deviceId : null;
  if (device && (await q1(`SELECT 1 FROM devices WHERE id = $1 AND user_id <> $2`, [device, userId]))) device = null;
  device = device || crypto.randomUUID();
  const kind = DEVICE_KINDS.has(deviceKind) ? deviceKind : "desktop";
  // A new device on an account already signed in on as many as allowed: refused, with the
  // way out. A device signing in again (its own id) always may.
  const max = maxDevices();
  if (max) {
    const others = await signedInCount(userId, { except: device });
    if (others >= max) throw Object.assign(new Error(`This account is signed in on ${others} device${others === 1 ? "" : "s"} already, the most allowed (${max}). Sign one out in KingsPresenter → Settings → Account → Devices, then try again.`), { statusCode: 403, code: "device_limit", signedIn: others, max });
  }
  await q(
    `INSERT INTO devices (id, user_id, name, kind) VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET last_seen = now(),
       name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE devices.name END`,
    [device, userId, clean(deviceName, 120), kind],
  );
  const refreshToken = crypto.randomBytes(32).toString("base64url");
  await q(
    `INSERT INTO refresh_tokens (token_hash, user_id, device_id, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(days => $5::int))`,
    [sha256(refreshToken), userId, device, clean(userAgent, 300) || null, REFRESH_DAYS],
  );
  const accessToken = await signAccess({ sub: userId, dev: device, name: user.name || user.username || "" });
  return { accessToken, refreshToken, expiresIn: ACCESS_TTL, deviceId: device, user };
}

/* ---------------------------------------------------------------------------
 * KingsChat
 * ------------------------------------------------------------------------- */

/** KingsChat's tokens for a sign-in code: with this app's client, else an earlier one's. */
async function exchangeKcCode(code) {
  for (const [clientId, secret] of [[KC_CLIENT_ID, KC_CLIENT_SECRET], ...KC_LEGACY_CLIENT_IDS.map((id) => [id, ""])]) {
    const resp = await fetch(KC_TOKEN_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "code", client_id: clientId, code, ...(secret ? { client_secret: secret } : {}) }),
    }).catch(() => null);
    if (!resp || !resp.ok) continue;
    const json = await resp.json().catch(() => null);
    const accessToken = json?.access_token ?? json?.accessToken ?? null;
    if (accessToken) return { accessToken };
  }
  return null;
}

/** The signed-in person's KingsChat profile: GET /developer/api/user/profile with the project's
 *  api-key and their token, answered with { profile: { id, name, username, email, phone_number,
 *  avatar, … } }. A key from another project than KC_CLIENT_ID's is refused for anyone who
 *  signed in through this one (403 user_not_authorized). */
async function fetchKcProfile(accessToken) {
  const headers = { Accept: "application/json", "api-key": KC_API_KEY, Authorization: `Bearer ${accessToken}` };
  const resp = await fetch(KC_PROFILE_URL, { headers }).catch((err) => { console.error(`[kp] KingsChat profile: no answer: ${err.message}`); return null; });
  if (!resp) return null;
  const json = await resp.json().catch(() => null);
  const p = json?.profile ?? json?.user ?? null;
  if (!resp.ok || !p) {
    console.error(`[kp] KingsChat profile refused: ${resp.status} ${json?.error || ""} ${json?.message || ""}`.replace(/\s+/g, " ").trim());
    return null;
  }
  // The person's fields at the profile's top or in a nested `user`, under the names KingsChat
  // has used (kcID/id, profilePicture/avatar, phoneNumber/phone_number, emailAddress/email).
  const u = p.user && typeof p.user === "object" ? p.user : p;
  const pick = (...keys) => { for (const k of keys) { const v = p[k] ?? u[k]; if (v != null && v !== "") return v; } return null; };
  // Accounts have been keyed by kcID when KingsChat gives it, else id: every one is kept, so an
  // account made under any of them is found again (upsertKcUser).
  const kcIds = [...new Set([p.kcID, u.kcID, p.id, u.id, p.userID, u.userID].filter((v) => v != null && v !== "").map(String))];
  const username = pick("username");
  const phone = pick("phoneNumber", "phone_number", "phone");
  return {
    kcId: kcIds[0] || null,
    kcIds,
    username: username ? String(username).replace(/^@/, "") : null,
    name: pick("name") || [pick("firstName"), pick("lastName")].filter(Boolean).join(" ") || null,
    email: pick("emailAddress", "email"),
    phone: phone ? String(phone) : null,
    avatar: pick("profilePicture", "avatar", "displayPicture", "avatarUrl", "avatar_url", "picture"),
  };
}

async function upsertKcUser(profile) {
  const username = profile.username || null;
  // The account under any of the person's KingsChat ids: the one keyed by the first (kcID) when
  // there are two, else the oldest (an account made since under another id is not the person's own).
  const ids = profile.kcIds?.length ? profile.kcIds : profile.kcId ? [profile.kcId] : [];
  let row =
    (ids.length ? await q1(`SELECT id FROM users WHERE kc_id = ANY($1::text[]) ORDER BY (kc_id = $2) DESC, created_at ASC LIMIT 1`, [ids, profile.kcId]) : null) ||
    (username ? await q1(`SELECT id FROM users WHERE kc_id IS NULL AND lower(kc_username) = lower($1)`, [username]) : null);
  if (row) {
    await q(
      `UPDATE users SET kc_id = COALESCE($2, kc_id), kc_username = COALESCE($3, kc_username),
              kc_name = COALESCE($4, kc_name), kc_avatar = COALESCE($5, kc_avatar),
              email = COALESCE($6, email), phone = COALESCE($7, phone), updated_at = now(), last_login_at = now()
       WHERE id = $1`,
      [row.id, profile.kcId, username, profile.name, profile.avatar, profile.email, profile.phone],
    );
  } else {
    row = await q1(
      `INSERT INTO users (id, kc_id, kc_username, kc_name, kc_avatar, email, phone, last_login_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now()) RETURNING id`,
      [crypto.randomUUID(), profile.kcId, username, profile.name, profile.avatar, profile.email, profile.phone],
    );
  }
  return row.id;
}

/** A KingsChat code (or access token) → a KingsPresenter user, or an error to send. */
async function kingsChatUser({ code, accessToken }) {
  if (!KC_API_KEY) return { error: [500, "kc_not_configured", "KingsChat sign-in is not set up on this server (KP_KC_API_KEY)."] };
  if (!accessToken) {
    if (!KC_CLIENT_ID) return { error: [500, "kc_not_configured", "KingsChat sign-in is not set up on this server (KP_KC_CLIENT_ID)."] };
    const tokens = await exchangeKcCode(code);
    if (!tokens) return { error: [502, "kc_exchange_failed", "Could not exchange the KingsChat code."] };
    accessToken = tokens.accessToken;
  }
  const profile = await fetchKcProfile(accessToken);
  if (!profile) return { error: [502, "kc_profile_failed", "Could not read your KingsChat profile."] };
  if (!profile.kcId && !profile.username) return { error: [502, "kc_no_identity", "KingsChat did not return an identity."] };
  return { userId: await upsertKcUser(profile) };
}

// The page KingsChat sends people back to (the app's registered redirect is this API's own
// callback). In KingsPresenter Remote's sign-in view it hands the phone its tokens; in a
// browser it opens KingsPresenter with a one-time ticket (kingspresenter://auth?ticket=…),
// which the app swaps for its tokens at POST /kp/auth/ticket. Nothing is posted to an
// opening window: a page that opened KingsChat's sign-in is not thereby KingsPresenter.
function callbackPage(payload) {
  const data = JSON.stringify({ type: "kp-auth", ...payload }).replace(/</g, "\\u003c");
  const name = String(payload.user?.name || payload.user?.username || "").replace(/[<>&"]/g, "");
  const link = payload.deepLink ? String(payload.deepLink).replace(/["<>&]/g, "") : "";
  const body = payload.status
    ? `<p id="m">Signed in${name ? ` as <b>${name}</b>` : ""}. Returning to KingsPresenter…</p>
<p id="open" hidden><a class="btn" href="${link}">Open KingsPresenter</a><br><small>If nothing happens, open KingsPresenter and sign in from Settings → Account.</small></p>`
    : `<p id="m">${payload.message ? String(payload.message).replace(/[<>&"]/g, "") : `Sign-in did not work${payload.error ? ` (${String(payload.error).replace(/[<>&"]/g, "")})` : ""}. Close this and try again.`}</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KingsPresenter</title><style>body{font-family:system-ui,sans-serif;background:#1c1d21;color:#f2f3f5;display:grid;place-items:center;min-height:100vh;margin:0}p{max-width:22rem;text-align:center;line-height:1.5}.btn{display:inline-block;margin:.5rem 0;padding:.6rem 1.2rem;border-radius:.5rem;background:#3b82f6;color:#fff;text-decoration:none;font-weight:600}small{color:#9aa0a6}</style></head>
<body>${body}
<script>var d=${data};try{if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(JSON.stringify(d));}else if(d.status&&d.deepLink){document.getElementById("open").hidden=false;setTimeout(function(){location.href=d.deepLink;},400);}}catch(e){}</script></body></html>`;
}

/** The code KingsChat sent, by whichever name it used, from the body (form or JSON) or the address. */
function codeSent(req) {
  for (const src of [req.body, req.query]) {
    if (!src || typeof src !== "object") continue;
    for (const k of ["code", "authCode", "authorizationCode", "authorization_code"]) {
      const v = clean(src[k], 4096);
      if (v) return v;
    }
  }
  return "";
}

/* ---------------------------------------------------------------------------
 * Routes
 * ------------------------------------------------------------------------- */

module.exports = function kingsPresenterRoutes({ openai = null } = {}) {
  const router = Router();
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.mkdirSync(RELEASES_DIR, { recursive: true });
  fs.mkdirSync(SONG_AUDIO_DIR, { recursive: true });

  // Never cache an API response; the database is ready before any route runs.
  router.use("/kp", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });
  router.use("/kp", asyncHandler(async (_req, _res, next) => { await ensureSchema(); next(); }));
  const app = [requireAppKey];
  const user = [requireAppKey, requireUser];

  router.get("/kp/ping", asyncHandler(async (_req, res) => {
    const row = await q1(`SELECT count(*)::int AS users FROM users`);
    ok(res, { message: "kingspresenter api alive", users: row?.users ?? 0 });
  }));

  // What the apps need before anyone signs in: where to sign in, which relays to use.
  router.get("/kp/config", ...app, asyncHandler(async (_req, res) => {
    const relays = await q(`SELECT name, url, region FROM relays WHERE active ORDER BY id`);
    ok(res, {
      kingschat: { clientId: KC_CLIENT_ID, loginUrl: KC_LOGIN_URL, redirectUri: SITE_URL ? `${SITE_URL}/auth/kingschat/callback` : null },
      relays,
    });
  }));

  /* ---- auth ------------------------------------------------------------ */

  // issue() refusing a device over the account's limit: the refusal, as the answer.
  const limited = (res, err) => { if (err?.code !== "device_limit" && err?.code !== "account_disabled") throw err; return fail(res, 403, err.code, err.message); };

  router.post("/kp/auth/kingschat", ...app, asyncHandler(async (req, res) => {
    const code = clean(req.body?.code || req.body?.authCode, 4096);
    const accessToken = clean(req.body?.accessToken, 4096);
    if (!code && !accessToken) return fail(res, 400, "missing_code", "Provide `code` from KingsChat, or an `accessToken`.");
    const kc = await kingsChatUser({ code, accessToken });
    if (kc.error) return fail(res, ...kc.error);
    let out;
    try {
      out = await issue(kc.userId, { deviceId: req.body?.deviceId, deviceName: req.body?.deviceName, deviceKind: req.body?.deviceKind, userAgent: req.get("user-agent") });
    } catch (err) { return limited(res, err); }
    ok(res, out);
  }));

  // KingsChat's redirect: the app's registered redirect URL is this route, and KingsChat
  // posts the code here as a form (or puts it in the address). No app key: KingsChat
  // itself calls it. The person is signed in here, and the page hands the result on:
  // tokens to KingsPresenter Remote's sign-in view, a one-time ticket to the desktop
  // app (the desktop usually takes the code before this page loads, and needs neither).
  router.all("/kp/auth/kingschat/callback", asyncHandler(async (req, res) => {
    res.type("html");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const code = codeSent(req);
    if (!code) return res.status(400).send(callbackPage({ status: false, error: "missing_code" }));
    const forAdmin = req.query.for === "admin";
    if (forAdmin && !ADMIN_SITE_URL) return res.status(400).send(callbackPage({ status: false, error: "admin_site_off", message: "Signing in to the admin website is not set up on this server (KP_ADMIN_SITE_URL)." }));
    const kc = await kingsChatUser({ code });
    if (kc.error) return res.status(kc.error[0]).send(callbackPage({ status: false, error: kc.error[1] }));
    // The admin website's sign-in: no device and no tokens, only a ticket naming the person,
    // handed back to that one site (never to an address the request names).
    if (forAdmin) {
      const ticket = crypto.randomBytes(32).toString("base64url");
      await q(`INSERT INTO signin_tickets (ticket_hash, user_id, page_token_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4::int))`,
        [sha256(ticket), kc.userId, ADMIN_TICKET, TICKET_SECONDS]);
      return res.redirect(303, `${ADMIN_SITE_URL}/admin/auth/kingschat?ticket=${encodeURIComponent(ticket)}`);
    }
    let out;
    try {
      out = await issue(kc.userId, { deviceKind: clean(req.query.kind, 20) || "phone", deviceName: clean(req.query.device, 120), userAgent: req.get("user-agent") });
    } catch (err) {
      if (err?.code !== "device_limit" && err?.code !== "account_disabled") throw err;
      return res.status(403).send(callbackPage({ status: false, error: err.code, message: err.message }));
    }
    // The ticket remembers the tokens made for the page, so the app's collecting it can
    // retire them (a browser sign-in would otherwise leave a phantom phone on the account).
    const ticket = crypto.randomBytes(32).toString("base64url");
    await q(`INSERT INTO signin_tickets (ticket_hash, user_id, page_token_hash, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4::int))`,
      [sha256(ticket), kc.userId, sha256(out.refreshToken), TICKET_SECONDS]);
    res.send(callbackPage({ status: true, ...out, ticket, deepLink: `kingspresenter://auth?ticket=${ticket}` }));
  }));

  // The desktop app, opened by the callback page's link: its ticket for its tokens. Once.
  router.post("/kp/auth/ticket", ...app, asyncHandler(async (req, res) => {
    const ticket = clean(req.body?.ticket, 200);
    if (!ticket) return fail(res, 400, "missing_ticket", "Provide the `ticket` from the sign-in page.");
    await q(`DELETE FROM signin_tickets WHERE expires_at < now()`);
    const row = await q1(`DELETE FROM signin_tickets WHERE ticket_hash = $1 AND expires_at > now() AND page_token_hash IS DISTINCT FROM $2 RETURNING user_id, page_token_hash`, [sha256(ticket), ADMIN_TICKET]);
    if (!row) return fail(res, 401, "invalid_ticket", "That sign-in has expired or was used already. Sign in again.");
    if (row.page_token_hash) {
      const gone = await q1(`DELETE FROM refresh_tokens WHERE token_hash = $1 RETURNING device_id`, [row.page_token_hash]);
      if (gone?.device_id) await q(`DELETE FROM devices WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM refresh_tokens WHERE device_id = $1)`, [gone.device_id]);
    }
    let out;
    try {
      out = await issue(row.user_id, { deviceId: req.body?.deviceId, deviceName: req.body?.deviceName, deviceKind: req.body?.deviceKind || "desktop", userAgent: req.get("user-agent") });
    } catch (err) { return limited(res, err); }
    ok(res, out);
  }));

  // The admin website's server: who signed in with the ticket the callback gave it. Once, and
  // only a ticket made for the admin website; no tokens are made.
  router.post("/kp/auth/identify", ...app, asyncHandler(async (req, res) => {
    const ticket = clean(req.body?.ticket, 200);
    if (!ticket) return fail(res, 400, "missing_ticket", "Provide the `ticket` from the sign-in.");
    await q(`DELETE FROM signin_tickets WHERE expires_at < now()`);
    const row = await q1(`DELETE FROM signin_tickets WHERE ticket_hash = $1 AND expires_at > now() AND page_token_hash = $2 RETURNING user_id`, [sha256(ticket), ADMIN_TICKET]);
    if (!row) return fail(res, 401, "invalid_ticket", "That sign-in has expired or was used already. Sign in again.");
    const user = await getUserById(row.user_id);
    if (!user) return fail(res, 401, "invalid_ticket", "That account no longer exists.");
    ok(res, { user: { id: user.id, username: user.username, name: user.name } });
  }));

  // A new access token for a refresh token, which is used up and replaced.
  router.post("/kp/auth/refresh", ...app, asyncHandler(async (req, res) => {
    const hash = sha256(clean(req.body?.refreshToken, 512));
    const row = await q1(
      `DELETE FROM refresh_tokens WHERE token_hash = $1 AND expires_at > now() RETURNING user_id, device_id`, [hash]);
    if (!row) return fail(res, 401, "invalid_token", "Sign in again.");
    const out = await issue(row.user_id, { deviceId: row.device_id, deviceName: req.body?.deviceName, userAgent: req.get("user-agent") });
    ok(res, out);
  }));

  router.post("/kp/auth/logout", ...app, asyncHandler(async (req, res) => {
    await q(`DELETE FROM refresh_tokens WHERE token_hash = $1`, [sha256(clean(req.body?.refreshToken, 512))]);
    ok(res, { message: "signed out" });
  }));

  /* ---- account --------------------------------------------------------- */

  router.get("/kp/me", ...user, asyncHandler(async (req, res) => {
    const u = await getUserById(req.kpUserId);
    if (!u) return fail(res, 401, "invalid_token", "This account no longer exists.");
    if (req.kpDeviceId) await q(`UPDATE devices SET last_seen = now() WHERE id = $1 AND user_id = $2`, [req.kpDeviceId, u.id]);
    ok(res, { user: u, devices: { signedIn: await signedInCount(u.id), max: maxDevices() }, cloud: await cloudAllowance(u.id) });
  }));

  // The computers and phones signed in to this account; signing one out.
  router.get("/kp/devices", ...user, asyncHandler(async (req, res) => {
    const rows = await q(
      `SELECT d.id, d.name, d.kind, d.created_at, d.last_seen,
              EXISTS (SELECT 1 FROM refresh_tokens t WHERE t.device_id = d.id AND t.expires_at > now()) AS signed_in
       FROM devices d WHERE d.user_id = $1 ORDER BY d.last_seen DESC`, [req.kpUserId]);
    const devices = rows.map((d) => ({ id: d.id, name: d.name, kind: d.kind, createdAt: d.created_at, lastSeen: d.last_seen, signedIn: d.signed_in, current: d.id === req.kpDeviceId }));
    ok(res, { devices, signedIn: devices.filter((d) => d.signedIn).length, max: maxDevices() });
  }));

  router.delete("/kp/devices/:id", ...user, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) return fail(res, 400, "invalid_device", "No such device.");
    const gone = await q(`DELETE FROM devices WHERE id = $1 AND user_id = $2 RETURNING id`, [req.params.id, req.kpUserId]);
    if (!gone.length) return fail(res, 404, "not_found", "No such device.");
    ok(res, { deleted: true });
  }));

  /**
   * Deletes an account and everything in it: its library, media (and their files, unless another
   * account has the same one), recording summaries, cloud listening, devices and sign-ins. Its
   * copies and remote sessions stay, no longer linked to it.
   */
  async function deleteAccount(userId) {
    const media = await q(`SELECT storage_key FROM media_objects WHERE user_id = $1`, [userId]);
    await q(`DELETE FROM users WHERE id = $1`, [userId]);
    for (const m of media) {
      const still = await q1(`SELECT 1 FROM media_objects WHERE storage_key = $1`, [m.storage_key]);
      if (!still) await fsp.rm(path.join(MEDIA_DIR, m.storage_key), { force: true }).catch(() => {});
    }
  }

  // The signed-in account deletes itself.
  router.delete("/kp/account", ...user, asyncHandler(async (req, res) => {
    await deleteAccount(req.kpUserId);
    ok(res, { deleted: true });
  }));

  /* ---- library sync ---------------------------------------------------- */

  router.get("/kp/sync/pull", ...user, asyncHandler(async (req, res) => {
    const since = Number(req.query.since) || 0;
    const rows = await q(`SELECT * FROM documents WHERE user_id = $1 AND seq > $2 ORDER BY seq LIMIT 500`, [req.kpUserId, since]);
    ok(res, {
      changes: rows.map((r) => ({ kind: r.kind, id: r.id, rev: r.rev, updatedAt: r.updated_at.toISOString(), deletedAt: r.deleted_at ? r.deleted_at.toISOString() : null, doc: r.json })),
      cursor: rows.length ? Number(rows[rows.length - 1].seq) : since,
      more: rows.length === 500,
    });
  }));

  // Last writer wins, by the document's updatedAt.
  router.post("/kp/sync/push", ...user, asyncHandler(async (req, res) => {
    const docs = Array.isArray(req.body?.docs) ? req.body.docs.slice(0, 500) : [];
    const accepted = [];
    const rejected = [];
    let cursor = 0;
    for (const d of docs) {
      if (!KINDS.has(d?.kind) || !d.id || !d.doc || typeof d.doc !== "object") continue;
      const id = clean(d.id, 200);
      const current = await q1(`SELECT rev, json, updated_at FROM documents WHERE user_id = $1 AND kind = $2 AND id = $3`, [req.kpUserId, d.kind, id]);
      const incomingAt = new Date(d.doc.updatedAt || d.updatedAt || Date.now());
      if (Number.isNaN(incomingAt.getTime())) continue;
      if (current && current.updated_at > incomingAt) { rejected.push({ kind: d.kind, id, current: current.json }); continue; }
      const rev = Math.max(Number(d.doc.rev) || 1, (current?.rev || 0) + 1);
      const row = await q1(
        `INSERT INTO documents (user_id, kind, id, rev, json, updated_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, kind, id) DO UPDATE SET rev = excluded.rev, json = excluded.json, updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at, seq = nextval('documents_seq_seq')
         RETURNING seq`,
        [req.kpUserId, d.kind, id, rev, { ...d.doc, rev }, incomingAt, d.doc.deletedAt ? new Date(d.doc.deletedAt) : null],
      );
      cursor = Number(row.seq);
      accepted.push({ kind: d.kind, id, rev });
    }
    ok(res, { accepted, rejected, cursor });
  }));

  /* ---- media ----------------------------------------------------------- */

  const shaOf = (req) => String(req.params.sha || "").toLowerCase();
  router.head("/kp/media/:sha", ...user, asyncHandler(async (req, res) => {
    const m = await q1(`SELECT 1 FROM media_objects WHERE user_id = $1 AND sha256 = $2`, [req.kpUserId, shaOf(req)]);
    res.status(m ? 200 : 404).end();
  }));

  router.put("/kp/media/:sha", ...user, express.raw({ type: () => true, limit: MAX_MEDIA }), asyncHandler(async (req, res) => {
    const sha = shaOf(req);
    if (!/^[a-f0-9]{64}$/.test(sha)) return fail(res, 400, "bad_hash", "The address must be the file's sha256.");
    if (!Buffer.isBuffer(req.body) || !req.body.length) return fail(res, 400, "empty_upload", "The upload was empty.");
    if (crypto.createHash("sha256").update(req.body).digest("hex") !== sha) return fail(res, 400, "hash_mismatch", "The file does not match its hash.");
    const storageKey = `${sha.slice(0, 2)}/${sha}`;
    await fsp.mkdir(path.join(MEDIA_DIR, sha.slice(0, 2)), { recursive: true });
    await fsp.writeFile(path.join(MEDIA_DIR, storageKey), req.body);
    await q(`INSERT INTO media_objects (user_id, sha256, storage_key, bytes, mime) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [req.kpUserId, sha, storageKey, req.body.length, clean(req.get("content-type"), 120)]);
    res.status(201);
    ok(res, { sha256: sha, bytes: req.body.length });
  }));

  router.get("/kp/media/:sha", ...user, asyncHandler(async (req, res) => {
    const m = await q1(`SELECT storage_key, mime FROM media_objects WHERE user_id = $1 AND sha256 = $2`, [req.kpUserId, shaOf(req)]);
    if (!m) return fail(res, 404, "not_found", "No such file.");
    res.type(m.mime || "application/octet-stream");
    fs.createReadStream(path.join(MEDIA_DIR, m.storage_key)).on("error", () => res.status(404).end()).pipe(res);
  }));

  /* ---- Remote: relays and sessions ------------------------------------ */

  router.get("/kp/relays", ...app, asyncHandler(async (_req, res) => {
    ok(res, { relays: await q(`SELECT name, url, region FROM relays WHERE active ORDER BY id`) });
  }));

  // A relay reports what happens on it: a church computer's session opening or closing,
  // phones joining and leaving. Only relays with KP_RELAY_KEY may.
  router.post("/kp/relay/events", asyncHandler(async (req, res) => {
    if (!RELAY_KEY || !safeEqual(sha256(clean(req.header("x-relay-key"), 512)), sha256(RELAY_KEY))) {
      return fail(res, 401, "unauthorized_relay", "Invalid or missing x-relay-key.");
    }
    const url = clean(req.body?.relay, 300);
    let relayId = null;
    if (/^wss?:\/\//.test(url)) {
      const r = await q1(
        `INSERT INTO relays (name, url) VALUES ($1, $2)
         ON CONFLICT (url) DO UPDATE SET last_seen_at = now(), updated_at = now() RETURNING id`,
        [clean(req.body?.name, 80) || "KingsPresenter", url]);
      relayId = r.id;
    }
    const events = Array.isArray(req.body?.events) ? req.body.events.slice(0, 200) : [];
    for (const e of events) {
      const sid = clean(e?.sessionId, 64);
      if (!sid) continue;
      const owner = isUuid(e.userId) ? e.userId : null;
      switch (e.t) {
        case "opened":
          await q(
            `INSERT INTO remote_sessions (id, relay_id, user_id, name) VALUES ($1, $2, (SELECT id FROM users WHERE id = $3), $4)
             ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), closed_at = NULL, close_reason = NULL, name = excluded.name`,
            [sid, relayId, owner, clean(e.name, 80)]);
          break;
        case "closed":
          await q(`UPDATE remote_sessions SET closed_at = now(), close_reason = $2, last_seen_at = now() WHERE id = $1`, [sid, clean(e.reason, 120) || null]);
          await q(`UPDATE remote_joins SET left_at = now() WHERE session_id = $1 AND left_at IS NULL`, [sid]);
          break;
        case "join":
          await q(
            `INSERT INTO remote_joins (session_id, remote_id, user_id, name, mode, via)
             SELECT $1, $2, (SELECT id FROM users WHERE id = $3), $4, $5, $6 WHERE EXISTS (SELECT 1 FROM remote_sessions WHERE id = $1)`,
            [sid, clean(e.remoteId, 64), owner, clean(e.phone, 60), clean(e.mode, 20), clean(e.via, 20)]);
          break;
        case "leave":
          await q(`UPDATE remote_joins SET left_at = now() WHERE session_id = $1 AND remote_id = $2 AND left_at IS NULL`, [sid, clean(e.remoteId, 64)]);
          break;
        default: break;
      }
    }
    ok(res, { received: events.length });
  }));

  // This account's church computers' Remote sessions, newest first, with the phones that joined.
  /* ---- Cloud listening: the monthly allowance ------------------------- */

  // How much cloud listening the account has this month: its limit, what is used, what is
  // left, and when it starts again. The desktop app asks before it listens online.
  router.get("/kp/listening", ...user, asyncHandler(async (req, res) => {
    ok(res, { cloud: await cloudAllowance(req.kpUserId) });
  }));

  // What a computer used ({ seconds } of sound sent to be recognised online, since its last
  // report): added to this month's, and the allowance as it now stands sent back.
  router.post("/kp/listening/usage", ...user, asyncHandler(async (req, res) => {
    const seconds = Math.round(Number(req.body?.seconds));
    if (!Number.isFinite(seconds) || seconds < 0) return fail(res, 400, "bad_request", "seconds must be a number, 0 or more.");
    const add = Math.min(seconds, MAX_CLOUD_REPORT_SECONDS);
    if (add > 0) {
      await q(`INSERT INTO cloud_usage (user_id, month, seconds) VALUES ($1, $2, $3)
               ON CONFLICT (user_id, month) DO UPDATE SET seconds = cloud_usage.seconds + EXCLUDED.seconds, updated_at = now()`,
        [req.kpUserId, thisMonth(), add]);
    }
    ok(res, { cloud: await cloudAllowance(req.kpUserId) });
  }));

  // A token for one Cloud listening stream, for a signed-in account with time left this month.
  // The token is good for a few seconds (KP_DEEPGRAM_TOKEN_SECONDS, 30): long enough to open
  // the stream, which then runs as long as it is used. The speech service's key never leaves
  // this server, so a copy of the app has nothing worth taking.
  const tokensGiven = new Map(); // user id → when this last hour's tokens were given
  router.post("/kp/listening/token", ...user, asyncHandler(async (req, res) => {
    const key = deepgramKey();
    if (!key) return fail(res, 503, "cloud_off", "Cloud listening is not set up on this server.");
    const cloud = await cloudAllowance(req.kpUserId);
    if (cloud.remainingSeconds <= 0) {
      return res.status(403).json({ status: false, error: "cloud_used", message: cloud.limitSeconds ? "This month's Cloud listening has been used." : "Cloud listening is not available on your account.", cloud });
    }
    const now = Date.now();
    const recent = (tokensGiven.get(req.kpUserId) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= cloudTokensPerHour()) return fail(res, 429, "too_many", "Cloud listening was started too many times this hour. Try again in a few minutes.");
    const resp = await fetch(`${deepgramUrl()}/v1/auth/grant`, {
      method: "POST",
      headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl_seconds: deepgramTokenSeconds() }),
    }).catch(() => null);
    const json = resp ? await resp.json().catch(() => null) : null;
    if (!resp?.ok || !json?.access_token) {
      console.error(`[kp] speech token refused: ${resp ? resp.status : "no answer"} ${json?.err_msg || json?.message || ""}`.trim());
      return fail(res, 502, "cloud_unavailable", "The speech service did not answer. Try again in a moment.");
    }
    recent.push(now);
    tokensGiven.set(req.kpUserId, recent);
    ok(res, { token: json.access_token, expiresIn: Number(json.expires_in) || deepgramTokenSeconds(), cloud });
  }));

  /* ---- Recordings: summaries by the AI ------------------------------- */

  // A recording's transcript (KingsPresenter posts it when a recording stops): its summary,
  // written by the AI and kept by recording id; the same transcript again costs nothing.
  router.post("/kp/recordings/summary", ...user, asyncHandler(async (req, res) => {
    if (!openai) return fail(res, 503, "summaries_off", "This server has no AI service for summaries (OPENAI_API_KEY is not set).");
    const read = readTranscript(req.body || {});
    if (read.error) return fail(res, read.tooLong ? 413 : 400, read.tooLong ? "too_long" : "bad_request", read.error);
    const { transcript, language } = read;
    const hash = sha256(JSON.stringify(transcript));
    const recordingId = clean(req.body.recordingId, 80) || `t-${hash.slice(0, 32)}`;
    const kept = await q1(`SELECT summary FROM recording_summaries WHERE user_id = $1 AND recording_id = $2 AND transcript_sha256 = $3`, [req.kpUserId, recordingId, hash]);
    if (kept) return ok(res, { ...kept.summary, cached: true });
    let summary;
    try { summary = await writeSummary(openai, { recordingId, language, transcript }); } catch (err) { if (!err.code) throw err; return fail(res, err.statusCode || 502, err.code, err.message); }
    await q(`INSERT INTO recording_summaries (user_id, recording_id, language, transcript_sha256, summary, model) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (user_id, recording_id) DO UPDATE SET language = EXCLUDED.language, transcript_sha256 = EXCLUDED.transcript_sha256, summary = EXCLUDED.summary, model = EXCLUDED.model, created_at = now()`,
      [req.kpUserId, recordingId, language, hash, JSON.stringify(summary), SUMMARY_MODEL]);
    ok(res, summary);
  }));

  router.get("/kp/recordings/summary/:recordingId", ...user, asyncHandler(async (req, res) => {
    const kept = await q1(`SELECT summary, created_at FROM recording_summaries WHERE user_id = $1 AND recording_id = $2`, [req.kpUserId, clean(req.params.recordingId, 80)]);
    if (!kept) return fail(res, 404, "not_found", "No summary for that recording.");
    ok(res, { ...kept.summary, createdAt: kept.created_at });
  }));

  /* ---- Updates: the installers ---------------------------------------- */

  // The build sends each installer here (scripts/update-upload.js in KingsPresenter): the
  // file as the body, its version, platform, hash and notes in headers. Streamed to disk,
  // not held in memory; a file whose hash does not match is thrown away.
  router.put("/kp/updates/upload", asyncHandler(async (req, res) => {
    if (!UPLOAD_KEY) return fail(res, 503, "uploads_off", "KP_UPDATE_UPLOAD_KEY is not set on this server.");
    const key = clean(req.header("x-upload-key"), 200);
    if (!key || !safeEqual(key, UPLOAD_KEY)) { req.resume(); return fail(res, 401, "unauthorized_upload_key", "Invalid or missing x-upload-key."); }
    const version = clean(req.header("x-version"), 40);
    const platform = clean(req.header("x-platform"), 20);
    const arch = clean(req.header("x-arch"), 20);
    const sha = clean(req.header("x-sha256"), 64).toLowerCase();
    const filename = clean(req.header("x-filename"), 200).replace(/[^\w .()+-]+/g, "") || `KingsPresenter-${version}-${arch}.${platform === "darwin" ? "dmg" : "exe"}`;
    let notes = "";
    try { notes = clean(Buffer.from(clean(req.header("x-notes"), 60000), "base64").toString("utf8"), 20000); } catch { notes = ""; }
    const bad = !/^\d+\.\d+\.\d+/.test(version) ? "x-version must be a version, e.g. 0.1.2."
      : !PLATFORMS.has(platform) ? "x-platform must be darwin or win32."
      : !ARCHES.has(arch) ? "x-arch must be arm64 or x64."
      : !/^[a-f0-9]{64}$/.test(sha) ? "x-sha256 must be the file's SHA-256." : "";
    if (bad) { req.resume(); return fail(res, 400, "bad_request", bad); }
    if (Number(req.header("content-length")) > MAX_RELEASE) { req.resume(); return fail(res, 413, "too_large", `An installer may be up to ${MAX_RELEASE / 1024 / 1024} MB.`); }
    const dir = path.join(RELEASES_DIR, version);
    await fsp.mkdir(dir, { recursive: true });
    const storageKey = `${version}/${platform}-${arch}-${filename}`;
    const file = path.join(RELEASES_DIR, storageKey);
    const part = `${file}.part`;
    const hash = crypto.createHash("sha256");
    const started = Date.now();
    const took = () => `${Math.round((Date.now() - started) / 1000)} s`;
    let bytes = 0;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part);
        req.on("data", (c) => { hash.update(c); bytes += c.length; if (bytes > MAX_RELEASE) req.destroy(Object.assign(new Error("too large"), { code: "too_large" })); });
        req.on("error", reject);
        req.on("aborted", () => reject(new Error("The upload stopped early.")));
        out.on("error", reject);
        out.on("finish", resolve);
        req.pipe(out);
      });
      if (!bytes) throw Object.assign(new Error("The upload was empty."), { code: "empty_upload" });
      if (hash.digest("hex") !== sha) throw Object.assign(new Error("The file does not match its hash."), { code: "hash_mismatch" });
    } catch (err) {
      await fsp.rm(part, { force: true });
      // Said in the server's log too: the build that sent it may not show why.
      console.error(`[kp] update upload ${storageKey} failed after ${bytes} of ${req.header("content-length") || "?"} bytes, ${took()}: ${err.message}`);
      const code = err.code === "too_large" ? "too_large" : err.code === "hash_mismatch" ? "hash_mismatch" : err.code === "empty_upload" ? "empty_upload" : "upload_failed";
      return fail(res, code === "too_large" ? 413 : 400, code, err.message);
    }
    await fsp.rename(part, file);
    console.log(`[kp] update upload ${storageKey}: ${bytes} bytes in ${took()}`);
    const row = await q1(
      `INSERT INTO releases (version, platform, arch, filename, storage_key, bytes, sha256, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (version, platform, arch) DO UPDATE SET filename = EXCLUDED.filename, storage_key = EXCLUDED.storage_key, bytes = EXCLUDED.bytes,
         sha256 = EXCLUDED.sha256, notes = EXCLUDED.notes, active = true, released_at = now()
       RETURNING *`,
      [version, platform, arch, filename, storageKey, bytes, sha, notes]);
    // An older file this one replaced (a different name for the same version and platform) goes.
    for (const f of await fsp.readdir(dir).catch(() => [])) if (f.startsWith(`${platform}-${arch}-`) && f !== `${platform}-${arch}-${filename}`) await fsp.rm(path.join(dir, f), { force: true });
    // x-required: 1 — everyone older must update to this one before using KingsPresenter again.
    const required = /^(1|true|yes)$/i.test(clean(req.header("x-required"), 8));
    if (required && newer(version, await setting("min_version"))) await setSetting("min_version", version);
    res.status(201);
    ok(res, { release: shapeRelease(req, row), required });
  }));

  /* ---- May this copy run? -------------------------------------------- */

  // The desktop app asks at start and every few hours (signed in or not): is this version
  // still allowed, and has this copy, or the account using it, been disabled? Each copy
  // has its own id (installId), so it can be seen and disabled on its own.
  router.get("/kp/app/check", ...app, asyncHandler(async (req, res) => {
    const installId = isUuid(req.query.installId) ? String(req.query.installId) : null;
    const version = clean(req.query.version, 40);
    const payload = await verifyAccess(bearerToken(req)); // optional: who is signed in on it
    let install = null;
    if (installId) {
      install = await q1(
        `INSERT INTO installs (id, user_id, name, platform, arch, version) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET user_id = COALESCE(EXCLUDED.user_id, installs.user_id), name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE installs.name END,
           platform = EXCLUDED.platform, arch = EXCLUDED.arch, version = EXCLUDED.version, last_seen = now()
         RETURNING *`,
        [installId, payload?.sub || null, clean(req.query.name, 120), clean(req.query.platform, 20), clean(req.query.arch, 20), version]);
    }
    const userId = payload?.sub || install?.user_id || null;
    const user = userId ? await q1(`SELECT disabled_at, disabled_reason FROM users WHERE id = $1`, [userId]) : null;
    if (install?.disabled_at) return ok(res, { allowed: false, reason: "disabled", message: install.disabled_reason || DISABLED_TEXT, minVersion: "" });
    if (user?.disabled_at) return ok(res, { allowed: false, reason: "disabled", message: user.disabled_reason || DISABLED_TEXT, minVersion: "" });
    const min = await setting("min_version");
    if (min && version && newer(min, version)) {
      const message = (await setting("min_version_message")) || `This version of KingsPresenter (${version}) is no longer supported. Update to ${min} or later to keep using it.`;
      return ok(res, { allowed: false, reason: "update", message, minVersion: min });
    }
    ok(res, { allowed: true, reason: "", message: "", minVersion: min });
  }));

  /* ---- Feedback ------------------------------------------------------- */

  // From the apps (Help → Send feedback), signed in or not: { kind: idea|problem|praise|other,
  // message, email?, installId?, app?, version?, platform?, details? }. At most 10 an hour from
  // one copy (or one address when it sends no id).
  const FEEDBACK_KINDS = ["idea", "problem", "praise", "other"];
  const FEEDBACK_STATUS = ["new", "seen", "done"];
  const feedbackTimes = new Map();
  const shapeFeedback = (r) => ({
    id: r.id, kind: r.kind, message: r.message, email: r.email, app: r.app, version: r.version, platform: r.platform, details: r.details || {},
    installId: r.install_id, user: r.user_id ? { id: r.user_id, username: r.kc_username || "", name: r.kc_name || "" } : null,
    status: r.status, note: r.note, createdAt: r.created_at,
  });
  router.post("/kp/feedback", ...app, asyncHandler(async (req, res) => {
    const b = req.body || {};
    const message = clean(b.message, 5000);
    if (message.length < 3) return fail(res, 400, "missing_message", "Write what you would like to tell us.");
    const email = clean(b.email, 200);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, "bad_email", "That email address does not look right.");
    const installId = isUuid(b.installId) ? String(b.installId) : null;
    const who = installId || req.ip || "?";
    const now = Date.now();
    const recent = (feedbackTimes.get(who) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= 10) return fail(res, 429, "too_many", "That is a lot of feedback in one hour: please try again a little later.");
    recent.push(now);
    feedbackTimes.set(who, recent);
    if (feedbackTimes.size > 5000) feedbackTimes.clear();
    // A few plain details about the copy (its system, language), when the person chose to send them.
    const details = {};
    if (b.details && typeof b.details === "object" && !Array.isArray(b.details)) {
      for (const [k, v] of Object.entries(b.details).slice(0, 20)) {
        if (typeof v === "string") details[clean(k, 40)] = clean(v, 300);
        else if (typeof v === "number" || typeof v === "boolean") details[clean(k, 40)] = v;
      }
    }
    const payload = await verifyAccess(bearerToken(req)); // optional: who sent it
    const row = await q1(
      `INSERT INTO feedback (kind, message, email, user_id, install_id, app, version, platform, details)
       VALUES ($1, $2, $3, (SELECT id FROM users WHERE id = $4::uuid), $5, $6, $7, $8, $9) RETURNING id, created_at`,
      [FEEDBACK_KINDS.includes(b.kind) ? b.kind : "other", message, email, isUuid(payload?.sub) ? payload.sub : null, installId,
        clean(b.app, 20) || "desktop", clean(b.version, 40), clean(b.platform, 40), JSON.stringify(details)]);
    ok(res, { feedback: { id: row.id, createdAt: row.created_at } });
  }));

  /* ---- The administrator ---------------------------------------------- */

  // Feedback, newest first: ?status=new|seen|done, ?kind=, ?q= (words in it, an email, an account).
  router.get("/kp/admin/feedback", requireAdmin, asyncHandler(async (req, res) => {
    const where = [];
    const args = [Math.min(500, Number(req.query.limit) || 100)];
    if (FEEDBACK_STATUS.includes(req.query.status)) { args.push(req.query.status); where.push(`f.status = $${args.length}`); }
    if (FEEDBACK_KINDS.includes(req.query.kind)) { args.push(req.query.kind); where.push(`f.kind = $${args.length}`); }
    const term = clean(req.query.q, 80).replace(/^@/, "");
    if (term) { args.push(`%${term}%`); where.push(`(f.message ILIKE $${args.length} OR f.email ILIKE $${args.length} OR u.kc_username ILIKE $${args.length} OR u.kc_name ILIKE $${args.length})`); }
    const rows = await q(
      `SELECT f.*, u.kc_username, u.kc_name FROM feedback f LEFT JOIN users u ON u.id = f.user_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY f.created_at DESC LIMIT $1`, args);
    const counts = await q(`SELECT status, count(*)::int AS n FROM feedback GROUP BY status`);
    ok(res, { feedback: rows.map(shapeFeedback), counts: Object.fromEntries(FEEDBACK_STATUS.map((st) => [st, counts.find((c) => c.status === st)?.n || 0])) });
  }));

  // One piece of feedback marked { status: new|seen|done }, with a note of what was done.
  router.post("/kp/admin/feedback/:id", requireAdmin, asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return fail(res, 404, "not_found", "No such feedback.");
    const status = FEEDBACK_STATUS.includes(req.body?.status) ? req.body.status : null;
    const note = req.body && "note" in req.body ? clean(req.body.note, 2000) : null;
    const row = await q1(
      `UPDATE feedback f SET status = COALESCE($2, f.status), note = COALESCE($3, f.note) WHERE f.id = $1
       RETURNING f.*, (SELECT kc_username FROM users WHERE id = f.user_id) AS kc_username, (SELECT kc_name FROM users WHERE id = f.user_id) AS kc_name`,
      [id, status, note]);
    if (!row) return fail(res, 404, "not_found", "No such feedback.");
    ok(res, { feedback: shapeFeedback(row) });
  }));

  const shapeInstall = (r) => ({
    id: r.id, name: r.name, platform: r.platform, arch: r.arch, version: r.version, firstSeen: r.first_seen, lastSeen: r.last_seen,
    disabled: Boolean(r.disabled_at), disabledReason: r.disabled_reason || "", user: r.user_id ? { id: r.user_id, username: r.kc_username, name: r.kc_name } : null,
  });

  // The copies that have asked, newest first; q: a computer's name, a version, or an account's name.
  router.get("/kp/admin/installs", requireAdmin, asyncHandler(async (req, res) => {
    const term = clean(req.query.q, 80);
    const rows = await q(
      `SELECT i.*, u.kc_username, u.kc_name FROM installs i LEFT JOIN users u ON u.id = i.user_id
       ${term ? `WHERE i.name ILIKE $2 OR i.version = $3 OR u.kc_username ILIKE $2 OR u.kc_name ILIKE $2 OR i.id::text = $3` : ""}
       ORDER BY i.last_seen DESC LIMIT $1`,
      term ? [Math.min(500, Number(req.query.limit) || 100), `%${term}%`, term] : [Math.min(500, Number(req.query.limit) || 100)]);
    ok(res, { installs: rows.map(shapeInstall) });
  }));

  // One copy on or off: { disabled: true, reason: "…" } (the reason is what it shows).
  router.post("/kp/admin/installs/:id", requireAdmin, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) return fail(res, 400, "invalid_install", "No such copy.");
    const off = Boolean(req.body?.disabled);
    const row = await q1(`UPDATE installs SET disabled_at = ${off ? "now()" : "NULL"}, disabled_reason = $2 WHERE id = $1 RETURNING *`, [req.params.id, off ? clean(req.body?.reason, 500) || null : null]);
    if (!row) return fail(res, 404, "not_found", "No such copy.");
    ok(res, { install: shapeInstall(row) });
  }));

  // Accounts: q a KingsChat username or name. With their copies and signed-in devices.
  const shapeAccount = (u, month) => ({
    id: u.id, username: u.kc_username, name: u.kc_name, createdAt: u.created_at, lastLoginAt: u.last_login_at, installs: u.installs, signedIn: u.signed_in,
    disabled: Boolean(u.disabled_at), disabledReason: u.disabled_reason || "", cloud: shapeCloud(u, month),
  });
  const ACCOUNT_SELECT = `SELECT u.id, u.kc_username, u.kc_name, u.created_at, u.last_login_at, u.disabled_at, u.disabled_reason, u.cloud_minutes,
              (SELECT count(*)::int FROM installs i WHERE i.user_id = u.id) AS installs,
              (SELECT count(DISTINCT t.device_id)::int FROM refresh_tokens t WHERE t.user_id = u.id AND t.expires_at > now()) AS signed_in,
              COALESCE((SELECT c.seconds FROM cloud_usage c WHERE c.user_id = u.id AND c.month = $1), 0) AS seconds
       FROM users u`;
  // An account by its id, or its KingsChat username (with or without the @).
  const accountWhere = (who, n) => (isUuid(who) ? `u.id = $${n}::uuid` : `lower(u.kc_username) = lower($${n})`);

  // Accounts: q a KingsChat username or name. With their copies, signed-in devices and this
  // month's cloud listening (used, and the limit: their own or the default).
  router.get("/kp/admin/users", requireAdmin, asyncHandler(async (req, res) => {
    const term = clean(req.query.q, 80).replace(/^@/, "");
    const month = thisMonth();
    const limit = Math.min(500, Number(req.query.limit) || 100);
    const rows = await q(
      `${ACCOUNT_SELECT} ${term ? `WHERE u.kc_username ILIKE $3 OR u.kc_name ILIKE $3 OR u.id::text = $4` : ""}
       ORDER BY u.last_login_at DESC NULLS LAST LIMIT $2`,
      term ? [month, limit, `%${term}%`, term] : [month, limit]);
    ok(res, { users: rows.map((u) => shapeAccount(u, month)), cloudMinutes: cloudMinutes() });
  }));

  // An account's own monthly cloud listening: { minutes } (0 stops it), or { minutes: null }
  // for the default (KP_CLOUD_MINUTES) again. What is used this month stays.
  router.post("/kp/admin/users/:id/cloud", requireAdmin, asyncHandler(async (req, res) => {
    const who = clean(req.params.id, 120).replace(/^@/, "");
    const raw = req.body?.minutes;
    const minutes = raw === null || raw === "" || raw === undefined ? null : Math.round(Number(raw));
    if (minutes !== null && (!Number.isFinite(minutes) || minutes < 0 || minutes > 100000)) return fail(res, 400, "bad_request", "minutes must be a whole number from 0 to 100000, or null for the default.");
    const found = await q1(`UPDATE users u SET cloud_minutes = $2 WHERE ${accountWhere(who, 1)} RETURNING u.id`, [who, minutes]);
    if (!found) return fail(res, 404, "not_found", "No such account.");
    const month = thisMonth();
    ok(res, { user: shapeAccount(await q1(`${ACCOUNT_SELECT} WHERE u.id = $2`, [month, found.id]), month) });
  }));

  // An account on or off (its id, or its KingsChat username): off, every copy it is signed in
  // on stops, and it cannot sign in or sync until it is on again.
  router.post("/kp/admin/users/:id", requireAdmin, asyncHandler(async (req, res) => {
    const who = clean(req.params.id, 120).replace(/^@/, "");
    const off = Boolean(req.body?.disabled);
    const row = await q1(
      `UPDATE users SET disabled_at = ${off ? "now()" : "NULL"}, disabled_reason = $2 WHERE ${isUuid(who) ? "id = $1::uuid" : "lower(kc_username) = lower($1)"} RETURNING id, kc_username, kc_name, disabled_at, disabled_reason`,
      [who, off ? clean(req.body?.reason, 500) || null : null]);
    if (!row) return fail(res, 404, "not_found", "No such account.");
    ok(res, { user: { id: row.id, username: row.kc_username, name: row.kc_name, disabled: Boolean(row.disabled_at), disabledReason: row.disabled_reason || "" } });
  }));

  // An account deleted (its id, or its KingsChat username), with everything in it (deleteAccount);
  // says what went. Signing in with KingsChat again makes a new, empty account: to keep someone
  // out, switch the account off instead.
  router.delete("/kp/admin/users/:id", requireAdmin, asyncHandler(async (req, res) => {
    const who = clean(req.params.id, 120).replace(/^@/, "");
    const row = await q1(
      `SELECT u.id, u.kc_username, u.kc_name,
         (SELECT count(*) FROM documents d WHERE d.user_id = u.id AND d.deleted_at IS NULL)::int AS documents,
         (SELECT count(*) FROM media_objects m WHERE m.user_id = u.id)::int AS media,
         (SELECT count(*) FROM recording_summaries r WHERE r.user_id = u.id)::int AS summaries,
         (SELECT count(*) FROM devices v WHERE v.user_id = u.id)::int AS devices
       FROM users u WHERE ${accountWhere(who, 1)}`, [who]);
    if (!row) return fail(res, 404, "not_found", "No such account.");
    await deleteAccount(row.id);
    ok(res, {
      deleted: true,
      user: { id: row.id, username: row.kc_username, name: row.kc_name },
      removed: { documents: row.documents, media: row.media, summaries: row.summaries, devices: row.devices },
    });
  }));

  // The oldest version allowed (everyone older must update before using KingsPresenter), and
  // what they are told. { minVersion: "" } lets every version run again.
  router.get("/kp/admin/policy", requireAdmin, asyncHandler(async (_req, res) => {
    ok(res, { minVersion: await setting("min_version"), message: await setting("min_version_message"), cloudMinutes: cloudMinutes() });
  }));
  router.put("/kp/admin/policy", requireAdmin, asyncHandler(async (req, res) => {
    const body = req.body || {};
    if ("minVersion" in body) {
      const v = clean(body.minVersion, 40).replace(/^v/i, "");
      if (v && !/^\d+\.\d+\.\d+/.test(v)) return fail(res, 400, "bad_request", "minVersion must be a version, e.g. 0.1.3, or empty.");
      await setSetting("min_version", v);
    }
    if ("message" in body) await setSetting("min_version_message", clean(body.message, 1000));
    ok(res, { minVersion: await setting("min_version"), message: await setting("min_version_message"), cloudMinutes: cloudMinutes() });
  }));

  const latestFor = async (platform, arch) => {
    let best = null;
    for (const r of await q(`SELECT * FROM releases WHERE platform = $1 AND arch = $2 AND active`, [platform, arch])) if (!best || newer(r.version, best.version)) best = r;
    return best;
  };

  // What KingsPresenter asks, a little after it starts and every few hours: the latest version
  // for its platform, when it is newer than the one asking; 204 when there is nothing newer.
  // Updates need no sign-in (the app key only): every copy can update, signed in or not.
  router.get("/kp/updates/latest", ...app, asyncHandler(async (req, res) => {
    const platform = clean(req.query.platform, 20) || "darwin";
    const arch = clean(req.query.arch, 20) || (platform === "darwin" ? "arm64" : "x64");
    const version = clean(req.query.version, 40);
    if (!PLATFORMS.has(platform) || !ARCHES.has(arch)) return fail(res, 400, "bad_request", "platform must be darwin or win32; arch arm64 or x64.");
    const best = await latestFor(platform, arch);
    if (!best || (version && !newer(best.version, version))) return res.status(204).end();
    const r = shapeRelease(req, best);
    ok(res, { version: r.version, notes: r.notes, url: r.url, size: r.size, sha256: r.sha256, releasedAt: r.releasedAt, filename: r.filename });
  }));

  router.get("/kp/updates/releases", ...user, asyncHandler(async (req, res) => {
    const rows = await q(`SELECT * FROM releases WHERE active ORDER BY released_at DESC LIMIT 100`);
    ok(res, { releases: rows.map((r) => shapeRelease(req, r)) });
  }));

  router.get("/kp/updates/files/:version/:platform/:arch", ...app, asyncHandler(async (req, res) => {
    const r = await q1(`SELECT * FROM releases WHERE version = $1 AND platform = $2 AND arch = $3 AND active`, [clean(req.params.version, 40), clean(req.params.platform, 20), clean(req.params.arch, 20)]);
    if (!r) return fail(res, 404, "not_found", "No such release.");
    const file = path.join(RELEASES_DIR, r.storage_key);
    let size;
    try { size = (await fsp.stat(file)).size; } catch { return fail(res, 404, "not_found", "The installer is not on this server any more."); }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(size));
    res.setHeader("Content-Disposition", `attachment; filename="${r.filename.replace(/"/g, "")}"`);
    res.setHeader("X-Sha256", r.sha256);
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }));

  // Daily devotionals (Rhapsody of Realities), every copy with the app key: a month at once (so a
  // copy keeps it for the days it is offline) or one day. The administrator publishes a month.
  const publicationOf = (req) => (PUBLICATIONS.has(clean(req.query.publication, 40)) ? clean(req.query.publication, 40) : "rhapsody");
  router.get("/kp/devotionals", ...app, asyncHandler(async (req, res) => {
    const month = clean(req.query.month, 7);
    if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 400, "bad_request", "month: YYYY-MM.");
    const rows = await q(`SELECT *, to_char(day, 'YYYY-MM-DD') AS day_text FROM devotionals WHERE publication = $1 AND to_char(day, 'YYYY-MM') = $2 ORDER BY day`, [publicationOf(req), month]);
    ok(res, { days: rows.map(shapeDay) });
  }));
  router.get("/kp/devotionals/:date", ...app, asyncHandler(async (req, res) => {
    if (!isDay(req.params.date)) return fail(res, 400, "bad_request", "date: YYYY-MM-DD.");
    const row = await q1(`SELECT *, to_char(day, 'YYYY-MM-DD') AS day_text FROM devotionals WHERE publication = $1 AND day = $2`, [publicationOf(req), req.params.date]);
    if (!row) return fail(res, 404, "not_found", "No devotional for that day yet.");
    ok(res, { day: shapeDay(row) });
  }));
  router.put("/kp/admin/devotionals", requireAdmin, asyncHandler(async (req, res) => {
    const days = Array.isArray(req.body?.days) ? req.body.days : [];
    if (!days.length || days.length > 400) return fail(res, 400, "bad_request", "days: 1 to 400 days.");
    const bad = days.findIndex((d) => dayProblem(d));
    if (bad >= 0) return fail(res, 400, "bad_day", `Day ${bad + 1}: ${dayProblem(days[bad])}`);
    const counts = { added: 0, updated: 0, unchanged: 0 };
    for (const d of days) {
      const publication = PUBLICATIONS.has(d.publication) ? d.publication : "rhapsody";
      const { date, publication: _p, updatedAt: _u, ...doc } = d;
      const next = { ...doc, title: clean(doc.title, 300) };
      // Compared as JSON by Postgres (its own key order): a month published again changes nothing.
      const before = await q1(`SELECT doc = $3::jsonb AS same FROM devotionals WHERE publication = $1 AND day = $2`, [publication, date, JSON.stringify(next)]);
      if (before?.same) { counts.unchanged += 1; continue; }
      await q(`INSERT INTO devotionals (publication, day, title, doc) VALUES ($1, $2, $3, $4)
               ON CONFLICT (publication, day) DO UPDATE SET title = EXCLUDED.title, doc = EXCLUDED.doc, updated_at = now()`,
        [publication, date, next.title, next]);
      counts[before ? "updated" : "added"] += 1;
    }
    ok(res, counts);
  }));
  // A day's photo (a JPEG): the administrator sends it after the day; every copy fetches it.
  router.put("/kp/admin/devotionals/:date/image", requireAdmin, asyncHandler(async (req, res) => {
    const date = req.params.date;
    if (!isDay(date)) { req.resume(); return fail(res, 400, "bad_request", "date: YYYY-MM-DD."); }
    const publication = publicationOf(req);
    if (!(await q1(`SELECT 1 FROM devotionals WHERE publication = $1 AND day = $2`, [publication, date]))) { req.resume(); return fail(res, 404, "not_found", "Publish the day before its photo."); }
    if (Number(req.header("content-length")) > MAX_DEVOTIONAL_IMAGE) { req.resume(); return fail(res, 413, "too_large", "A photo may be up to 4 MB."); }
    const chunks = [];
    let bytes = 0;
    for await (const c of req) { bytes += c.length; if (bytes > MAX_DEVOTIONAL_IMAGE) return fail(res, 413, "too_large", "A photo may be up to 4 MB."); chunks.push(c); }
    const body = Buffer.concat(chunks);
    if (!(body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff)) return fail(res, 400, "bad_image", "The photo must be a JPEG.");
    const file = devotionalImage(publication, date);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, body);
    const sha = crypto.createHash("sha256").update(body).digest("hex");
    await q(`UPDATE devotionals SET image_sha = $3, image_bytes = $4 WHERE publication = $1 AND day = $2`, [publication, date, sha, body.length]);
    ok(res, { date, image: { sha256: sha, bytes: body.length } });
  }));
  router.get("/kp/devotionals/:date/image", ...app, asyncHandler(async (req, res) => {
    if (!isDay(req.params.date)) return fail(res, 400, "bad_request", "date: YYYY-MM-DD.");
    const row = await q1(`SELECT image_sha FROM devotionals WHERE publication = $1 AND day = $2`, [publicationOf(req), req.params.date]);
    if (!row?.image_sha) return fail(res, 404, "not_found", "No photo for that day.");
    let body;
    try { body = await fsp.readFile(devotionalImage(publicationOf(req), req.params.date)); } catch { return fail(res, 404, "not_found", "The photo is not on this server any more."); }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("X-Sha256", row.image_sha);
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.end(body);
  }));

  router.delete("/kp/admin/devotionals/:date", requireAdmin, asyncHandler(async (req, res) => {
    if (!isDay(req.params.date)) return fail(res, 400, "bad_request", "date: YYYY-MM-DD.");
    const row = await q1(`DELETE FROM devotionals WHERE publication = $1 AND day = $2 RETURNING day`, [publicationOf(req), req.params.date]);
    if (!row) return fail(res, 404, "not_found", "No devotional for that day.");
    await fsp.rm(devotionalImage(publicationOf(req), req.params.date), { force: true });
    ok(res, { deleted: true, date: req.params.date });
  }));

  // The song catalogue: songs every copy may download into its library, signed in or not (the
  // app key only). The list is small (no words): a copy asks what is new since it last looked,
  // then fetches the songs it wants, up to 200 at a time.
  router.get("/kp/songs", ...app, asyncHandler(async (req, res) => {
    const since = clean(req.query.since, 40);
    const at = since && !Number.isNaN(Date.parse(since)) ? new Date(since) : null;
    const rows = await q(
      `SELECT id, title, doc->'tags' AS tags, rev, updated_at, deleted_at, ${RECORDINGS_OF} AS recordings FROM catalogue_songs s
       ${at ? "WHERE updated_at > $1" : "WHERE deleted_at IS NULL"} ORDER BY title`, at ? [at] : []);
    const last = await q1(`SELECT max(updated_at) AS at FROM catalogue_songs`);
    ok(res, {
      songs: rows.map((r) => ({ id: r.id, title: r.title, tags: r.tags || [], rev: r.rev, updatedAt: r.updated_at, ...(r.recordings ? { recordings: r.recordings } : {}), ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}) })),
      updatedAt: last?.at || null,
    });
  }));

  router.post("/kp/songs/fetch", ...app, asyncHandler(async (req, res) => {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map((id) => clean(id, 100)).filter(Boolean))];
    if (!ids.length || ids.length > 200) return fail(res, 400, "bad_request", "ids: 1 to 200 song ids.");
    const rows = await q(`SELECT id, doc, rev, updated_at, ${RECORDINGS_OF} AS recordings FROM catalogue_songs s WHERE id = ANY($1) AND deleted_at IS NULL`, [ids]);
    ok(res, { songs: rows.map((r) => ({ ...r.doc, id: r.id, catalogueRev: r.rev, updatedAt: r.updated_at, ...(r.recordings ? { recordings: r.recordings } : {}) })) });
  }));

  // A catalogue song's recording (its full recording or backing track), with the app key: the
  // file, a part of it when asked for one (Range: a player seeking), with its hash.
  router.get("/kp/songs/:id/recordings/:kind", ...app, asyncHandler(async (req, res) => {
    const r = await q1(
      `SELECT r.* FROM catalogue_recordings r JOIN catalogue_songs s ON s.id = r.song_id
       WHERE r.song_id = $1 AND r.kind = $2 AND s.deleted_at IS NULL`, [clean(req.params.id, 100), clean(req.params.kind, 20)]);
    if (!r) return fail(res, 404, "not_found", "This song has no such recording.");
    const file = path.join(SONG_AUDIO_DIR, r.storage_key);
    let size;
    try { size = (await fsp.stat(file)).size; } catch { return fail(res, 404, "not_found", "The recording is not on this server any more."); }
    res.setHeader("Content-Type", r.mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("X-Sha256", r.sha256);
    if (r.duration) res.setHeader("X-Duration", String(r.duration));
    res.setHeader("Content-Disposition", `inline; filename="${r.filename.replace(/"/g, "")}"`);
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.header("range") || "");
    let start = 0;
    let end = size - 1;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) { res.setHeader("Content-Range", `bytes */${size}`); return res.status(416).end(); }
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.setHeader("Content-Length", String(end - start + 1));
    fs.createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
  }));

  // The administrator publishes songs (a song that is already there, with the same words, is left
  // as it is; with other words its rev goes up, so copies can tell) and takes them down.
  router.put("/kp/admin/songs", requireAdmin, asyncHandler(async (req, res) => {
    const songs = Array.isArray(req.body?.songs) ? req.body.songs : [];
    if (!songs.length || songs.length > 500) return fail(res, 400, "bad_request", "songs: 1 to 500 songs.");
    const bad = songs.findIndex((s) => songProblem(s));
    if (bad >= 0) return fail(res, 400, "bad_song", `Song ${bad + 1}: ${songProblem(songs[bad])}`);
    const counts = { added: 0, updated: 0, unchanged: 0 };
    for (const s of songs) {
      const { id, rev: _rev, updatedAt: _u, createdAt: _c, catalogueRev: _cr, ...doc } = s;
      const row = await q1(
        `INSERT INTO catalogue_songs (id, title, doc) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, doc = EXCLUDED.doc, rev = catalogue_songs.rev + 1, updated_at = now(), deleted_at = NULL
           WHERE catalogue_songs.doc IS DISTINCT FROM EXCLUDED.doc OR catalogue_songs.deleted_at IS NOT NULL
         RETURNING rev`, [id, clean(doc.title, 200), doc]);
      if (!row) counts.unchanged += 1; else if (row.rev === 1) counts.added += 1; else counts.updated += 1;
    }
    ok(res, counts);
  }));

  // The administrator puts a catalogue song's recording here (KingsPresenter's
  // scripts/recordings-upload.js): the file as the body, its hash, name and length in headers.
  // Streamed to disk; the same file again is left as it is; another replaces the one before.
  router.put("/kp/admin/songs/:id/recordings/:kind", requireAdmin, asyncHandler(async (req, res) => {
    const id = clean(req.params.id, 100);
    const kind = clean(req.params.kind, 20);
    const sha = clean(req.header("x-sha256"), 64).toLowerCase();
    const filename = (clean(req.header("x-filename"), 200).replace(/[^\w .()+'-]+/g, "") || `${id}.mp3`).slice(0, 200);
    const ext = path.extname(filename).toLowerCase();
    const duration = Number(req.header("x-duration")) || null;
    const bad = !RECORDING_KINDS.has(kind) ? "kind: full or backing."
      : !/^[a-f0-9]{64}$/.test(sha) ? "x-sha256 must be the file's SHA-256."
      : !AUDIO_TYPES[ext] ? "x-filename must end in .mp3, .m4a, .aac, .wav, .ogg or .flac." : "";
    if (bad) { req.resume(); return fail(res, 400, "bad_request", bad); }
    if (Number(req.header("content-length")) > MAX_SONG_AUDIO) { req.resume(); return fail(res, 413, "too_large", `A recording may be up to ${MAX_SONG_AUDIO / 1024 / 1024} MB.`); }
    const song = await q1(`SELECT id FROM catalogue_songs WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!song) { req.resume(); return fail(res, 404, "not_found", "No such song in the catalogue."); }
    const before = await q1(`SELECT * FROM catalogue_recordings WHERE song_id = $1 AND kind = $2`, [id, kind]);
    if (before && before.sha256 === sha && fs.existsSync(path.join(SONG_AUDIO_DIR, before.storage_key))) { req.resume(); return ok(res, { unchanged: true, recording: shapeRecording(before) }); }
    const storageKey = `${id}/${kind}-${sha.slice(0, 16)}${ext}`;
    const file = path.join(SONG_AUDIO_DIR, storageKey);
    const part = `${file}.part`;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part);
        req.on("data", (c) => { hash.update(c); bytes += c.length; if (bytes > MAX_SONG_AUDIO) req.destroy(Object.assign(new Error("too large"), { code: "too_large" })); });
        req.on("error", reject);
        req.on("aborted", () => reject(new Error("The upload stopped early.")));
        out.on("error", reject);
        out.on("finish", resolve);
        req.pipe(out);
      });
      if (!bytes) throw Object.assign(new Error("The upload was empty."), { code: "empty_upload" });
      if (hash.digest("hex") !== sha) throw Object.assign(new Error("The file does not match its hash."), { code: "hash_mismatch" });
    } catch (err) {
      await fsp.rm(part, { force: true });
      const code = ["too_large", "hash_mismatch", "empty_upload"].includes(err.code) ? err.code : "upload_failed";
      return fail(res, code === "too_large" ? 413 : 400, code, err.message);
    }
    await fsp.rename(part, file);
    const row = await q1(
      `INSERT INTO catalogue_recordings (song_id, kind, filename, storage_key, mime, bytes, sha256, duration)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (song_id, kind) DO UPDATE SET filename = EXCLUDED.filename, storage_key = EXCLUDED.storage_key, mime = EXCLUDED.mime,
         bytes = EXCLUDED.bytes, sha256 = EXCLUDED.sha256, duration = EXCLUDED.duration, updated_at = now()
       RETURNING *`, [id, kind, filename, storageKey, AUDIO_TYPES[ext], bytes, sha, duration]);
    if (before && before.storage_key !== storageKey) await fsp.rm(path.join(SONG_AUDIO_DIR, before.storage_key), { force: true });
    await q(`UPDATE catalogue_songs SET updated_at = now() WHERE id = $1`, [id]); // copies asking what is new hear of it
    res.status(201);
    ok(res, { recording: shapeRecording(row) });
  }));

  // Every recording the catalogue has (for the upload script: what is up already, by hash).
  router.get("/kp/admin/recordings", requireAdmin, asyncHandler(async (_req, res) => {
    const rows = await q(`SELECT * FROM catalogue_recordings ORDER BY song_id, kind`);
    ok(res, { recordings: rows.map(shapeRecording) });
  }));

  router.delete("/kp/admin/songs/:id/recordings/:kind", requireAdmin, asyncHandler(async (req, res) => {
    const row = await q1(`DELETE FROM catalogue_recordings WHERE song_id = $1 AND kind = $2 RETURNING *`, [clean(req.params.id, 100), clean(req.params.kind, 20)]);
    if (!row) return fail(res, 404, "not_found", "This song has no such recording.");
    await fsp.rm(path.join(SONG_AUDIO_DIR, row.storage_key), { force: true });
    await q(`UPDATE catalogue_songs SET updated_at = now() WHERE id = $1`, [row.song_id]);
    ok(res, { deleted: true });
  }));

  router.delete("/kp/admin/songs/:id", requireAdmin, asyncHandler(async (req, res) => {
    const row = await q1(`UPDATE catalogue_songs SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [clean(req.params.id, 100)]);
    if (!row) return fail(res, 404, "not_found", "No such song.");
    ok(res, { deleted: true, id: row.id });
  }));

  router.get("/kp/remote/sessions", ...user, asyncHandler(async (req, res) => {
    const rows = await q(
      `SELECT s.id, s.name, s.opened_at, s.closed_at, s.close_reason, r.url AS relay_url,
              (SELECT count(*)::int FROM remote_joins j WHERE j.session_id = s.id) AS joins
       FROM remote_sessions s LEFT JOIN relays r ON r.id = s.relay_id
       WHERE s.user_id = $1 ORDER BY s.opened_at DESC LIMIT 100`, [req.kpUserId]);
    ok(res, { sessions: rows.map((s) => ({ id: s.id, name: s.name, openedAt: s.opened_at, closedAt: s.closed_at, closeReason: s.close_reason, relay: s.relay_url, joins: s.joins })) });
  }));

  return router;
};

// For scripts/kp-migrate.js and tests: making the database, and the pool (to close it).
module.exports.ensureSchema = ensureSchema;
module.exports.dbConfigFrom = dbConfigFrom;
module.exports.pool = pool;
module.exports.newer = newer;
module.exports.shapeSummary = shapeSummary;
