// The Midnight Party service (routes/midnight_party.js) against a local Postgres and stand-ins for
// KingsChat and KingsPass. Run: node --test test/midnight_party.test.js
// (MIDNIGHTPARTY_TEST_DATABASE_URL picks the database; it is made fresh, and dropped after.)
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Client } = require("pg");

const DB_URL = process.env.MIDNIGHTPARTY_TEST_DATABASE_URL || "postgres://localhost/midnightparty_test";
if (!["localhost", "127.0.0.1", "::1", ""].includes(new URL(DB_URL).hostname)) throw new Error("MIDNIGHTPARTY_TEST_DATABASE_URL must be a database on this computer");
const DB_NAME = new URL(DB_URL).pathname.slice(1);
const adminUrl = DB_URL.replace(/\/[^/?]+(\?|$)/, "/postgres$1");

// KingsChat: a code becomes a token, a token a profile; its messages API keeps what is sent in
// kcMessages. kcSelf is the project's own profile (messages to it are refused as KingsChat does).
const PROFILES = {
  "grace-code": { profile: { id: "kc-grace", kcID: "kcid-grace", user: { username: "graceguest", name: "Grace Adeyemi", emailAddress: "grace@example.test", phoneNumber: "+2348000000001", profilePicture: "https://kc/grace.jpg" } } },
  "john-code": { profile: { id: "kc-john", name: "John Okafor", username: "johnok" } },
  "tolu-code": { profile: { id: "kc-tolu", name: "Tolu Ade", username: "tolu" } },
  "amaka-code": { profile: { id: "kc-amaka", name: "Amaka Obi", username: "amaka", email: "amaka@example.test" } },
  "project-code": { profile: { id: "kc-project", name: "New Media", username: "newmedia" } },
  "ruth-code": { profile: { id: "kc-ruth", name: "Ruth Eze", username: "ruth", email: "ruth@example.test", phoneNumber: "+2348000000002" } },
  "femi-code": { profile: { id: "kc-femi", name: "Femi Bello", username: "femi", email: "femi@example.test", phoneNumber: "+2348000000003" } },
  "mary-code": { profile: { id: "kc-mary", user: { username: "maryj", name: "Mary Jane Okoro Ade", firstName: "Mary Jane", lastName: "Okoro Ade" } } },
  "uche-code": { profile: { id: "kc-uche", name: "Uche", username: "uche" } },
  "bola-code": { profile: { id: "kc-bola", name: "Bola Ige", username: "bola" } },
  "esther-code": { profile: { id: "kc-esther", name: "Esther Udo", username: "esther" } },
  "joy-code": { profile: { id: "kc-joy", name: "Joy Nwosu", username: "joy" } },
};
const kcMessages = [];
const kcSelf = "kc-project";
const kingschat = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/token") {
      const { code, client_id: clientId } = JSON.parse(body);
      if (!PROFILES[code] || clientId !== "test-client") { res.statusCode = 400; return res.end(JSON.stringify({ error: "invalid_grant" })); }
      return res.end(JSON.stringify({ access_token: `kc-${code}` }));
    }
    if (req.url === "/profile") {
      const code = (req.headers.authorization || "").replace(/^Bearer kc-/, "");
      if (!PROFILES[code]) { res.statusCode = 401; return res.end("{}"); }
      return res.end(JSON.stringify(PROFILES[code]));
    }
    if (req.url === "/messages" && req.method === "POST") {
      const msg = JSON.parse(body);
      kcMessages.push({ apiKey: req.headers["api-key"], ...msg });
      if (msg.recipient_id === kcSelf) { res.statusCode = 400; return res.end(JSON.stringify({ error: "cannot_send_to_self", message: "recipient_id is the sender itself." })); }
      return res.end(JSON.stringify({ status: "ok", message: { id: `msg-${kcMessages.length}` } }));
    }
    res.statusCode = 404; res.end("{}");
  });
});

// KingsPass's attendeewithkcuserid: each call is kept in `kingspass` (its form fields, event token
// and how it was sent). kpRefuse: kcuserids refused; kpAlready: kcuserids already on the list;
// kpCrash: kcuserids answered with a bare 500 while the call has a phone (or, set to "always",
// every time); kpSlowMs: how long an answer takes.
const kingspass = [];
const kpRefuse = new Set();
const kpAlready = new Set();
const kpCrash = new Map();
let kpSlowMs = 0;
const kingspassServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    res.setHeader("content-type", "application/json");
    if (req.url !== "/api/public/attendeewithkcuserid" || req.method !== "POST") { res.statusCode = 404; return res.end("{}"); }
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
    const fields = Object.fromEntries(form);
    if (kpSlowMs) await new Promise((r) => setTimeout(r, kpSlowMs));
    kingspass.push({ token: req.headers["x-event-token"], type: req.headers["content-type"], accept: req.headers.accept, fields });
    const crash = kpCrash.get(fields.kcuserid);
    if (crash === "always" || (crash === "phone" && fields.phone_number)) { res.statusCode = 500; return res.end(JSON.stringify({ error: true, status: 500 })); }
    if (kpRefuse.has(fields.kcuserid)) { res.statusCode = 422; return res.end(JSON.stringify({ success: false, message: { email: ["The email field is required."] } })); }
    if (kpAlready.has(fields.kcuserid)) { res.statusCode = 409; return res.end(JSON.stringify({ success: false, message: "Attendee already registered for this event" })); }
    return res.end(JSON.stringify({ success: true, attendee: { id: 9000 + kingspass.length, code: `KP-${kingspass.length}` } }));
  });
});

const until = async (check, what) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${what}`);
};
const kpFor = (kc) => kingspass.filter((k) => k.fields.kcuserid === kc);
const messagesTo = (kc) => kcMessages.filter((m) => m.recipient_id === kc);

let base, server, routes, db;
const api = async (method, path, { body, token, key = "app-key" } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
};
const row = async (kc) => (await db.query(`SELECT * FROM guests WHERE kc_user_id = $1`, [kc])).rows[0];

test.before(async () => {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  await new Promise((r) => kingschat.listen(0, "127.0.0.1", r));
  await new Promise((r) => kingspassServer.listen(0, "127.0.0.1", r));
  const kc = `http://127.0.0.1:${kingschat.address().port}`;
  Object.assign(process.env, {
    MIDNIGHTPARTY_SKIP_ENV_FILE: "1", MIDNIGHTPARTY_DATABASE_URL: DB_URL, MIDNIGHTPARTY_API_KEY: "app-key",
    MIDNIGHTPARTY_KC_CLIENT_ID: "test-client", MIDNIGHTPARTY_KC_API_KEY: "kc-project-key",
    MIDNIGHTPARTY_KC_TOKEN_URL: `${kc}/token`, MIDNIGHTPARTY_KC_PROFILE_URL: `${kc}/profile`, MIDNIGHTPARTY_KC_MESSAGES_URL: `${kc}/messages`,
    MIDNIGHTPARTY_SITE_URL: "https://party.example", MIDNIGHTPARTY_KINGSPASS_URL: `http://127.0.0.1:${kingspassServer.address().port}/api/`,
    MIDNIGHTPARTY_KINGSPASS_EVENT_TOKEN: "event-token",
    // Off unless it's on: these tests check the message too. The last test turns it off.
    MIDNIGHTPARTY_KC_MESSAGES: "on",
  });
  delete process.env.MIDNIGHTPARTY_TOKEN_SECRET;
  delete process.env.MIDNIGHTPARTY_KINGSPASS_TICKET_ID;
  routes = require("../routes/midnight_party");
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use(routes({}));
  app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ status: false, error: "internal_error", message: err.message }));
  server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  db = new Client({ connectionString: DB_URL });
  await db.connect();
});

test.after(async () => {
  server.close();
  kingschat.close();
  kingspassServer.close();
  await db.end();
  await routes.pool.end();
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.end();
});

let grace;

// Signs in and gives the title and name, as the site's form does; the sign-in's answer.
async function join(code, { title = "Bro.", firstName, lastName } = {}) {
  const r = await api("POST", "/midnightparty/auth/kingschat", { body: { code } });
  assert.equal(r.status, 200);
  const g = r.json.guest;
  const d = await api("PATCH", "/midnightparty/me", {
    token: r.json.accessToken, body: { title, firstName: firstName ?? g.firstName, lastName: lastName ?? g.lastName ?? "Guest" },
  });
  assert.equal(d.status, 200);
  return r.json;
}

test("ping makes the tables; everything else asks for the app key", async () => {
  const r = await api("GET", "/midnightparty/ping", { key: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.guests, 0);
  assert.equal((await api("GET", "/midnightparty/config", { key: null })).status, 401);
  assert.equal((await api("GET", "/midnightparty/config", { key: "wrong" })).status, 401);
  const cfg = await api("GET", "/midnightparty/config");
  assert.equal(cfg.json.kingschat.clientId, "test-client");
  assert.equal(cfg.json.kingschat.redirectUri, "https://party.example/auth/kingschat/callback");
  assert.equal(cfg.json.event.kingsPassTicketId, "2624");
});

test("sign-in refuses a missing or bad code", async () => {
  const none = await api("POST", "/midnightparty/auth/kingschat", { body: {} });
  assert.equal(none.status, 400);
  assert.equal(none.json.error, "missing_code");
  const bad = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "nope" } });
  assert.equal(bad.status, 502);
  assert.equal(bad.json.error, "kc_exchange_failed");
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM guests`)).rows[0].n, 0);
});

test("a first sign-in saves the guest and asks for their title and name; nothing goes to KingsPass before", async () => {
  const r = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "grace-code" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.created, true);
  assert.ok(r.json.accessToken);
  grace = r.json;
  assert.match(grace.guest.reference, /^NJ-[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(grace.guest.name, "Grace Adeyemi");
  assert.equal(grace.guest.email, "grace@example.test");
  assert.equal(grace.guest.detailsNeeded, true);
  assert.equal(grace.guest.title, null);
  assert.equal(grace.guest.firstName, "Grace");
  assert.equal(grace.guest.lastName, "Adeyemi");

  const early = await api("POST", "/midnightparty/pass", { token: grace.accessToken });
  assert.equal(early.status, 200);
  assert.equal(early.json.guest.passStatus, "pending");
  assert.equal(early.json.guest.detailsNeeded, true);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(kpFor("kc-grace").length, 0);
  assert.equal(messagesTo("kc-grace").length, 0);
  assert.equal((await row("kc-grace")).pass_attempts, 0);

  assert.equal((await api("PATCH", "/midnightparty/me", { body: { title: "Pastor", firstName: "Grace", lastName: "Adeyemi" } })).status, 401);
  const missing = await api("PATCH", "/midnightparty/me", { token: grace.accessToken, body: { title: "Pastor", firstName: "Grace", lastName: "  " } });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error, "missing_details");
  assert.equal((await row("kc-grace")).title, null);
});

test("giving the title and name issues the pass once, in that name, and tells them on KingsChat once", async () => {
  const d = await api("PATCH", "/midnightparty/me", { token: grace.accessToken, body: { title: " Pastor ", firstName: "Grace", lastName: "Adeyemi-Cole" } });
  assert.equal(d.status, 200);
  assert.equal(d.json.guest.detailsNeeded, false);
  assert.equal(d.json.guest.title, "Pastor");

  await until(async () => (await row("kc-grace"))?.message_status === "sent", "the message");
  const g = await row("kc-grace");
  assert.equal(g.pass_status, "issued");
  assert.equal(g.pass_attendee_id, "9001");
  assert.equal(g.pass_code, "KP-1");
  assert.deepEqual(g.kc_ids.sort(), ["kc-grace", "kcid-grace"]);

  const sent = kpFor("kc-grace");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].token, "event-token");
  assert.match(sent[0].type, /^application\/x-www-form-urlencoded/);
  assert.equal(sent[0].accept, "*/*");
  assert.deepEqual(sent[0].fields, {
    title: "Pastor", firstname: "Grace", lastname: "Adeyemi-Cole", email: "grace@example.test",
    phone_number: "+2348000000001", ticket_id: "2624", kcuserid: "kc-grace",
  });

  const msgs = messagesTo("kc-grace");
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].apiKey, "kc-project-key");
  assert.equal(msgs[0].message.body.text.body, [
    "🎟️ Your pass to The New Jerusalem: Dec 6th Midnight Party Celebration is confirmed!",
    "",
    `Reference: ${g.reference}`,
    "Date: Sunday, 6 December 2026",
    "Ticket holder: Pastor Grace Adeyemi-Cole",
    "",
    "Your ticket is on KingsPass, issued to grace@example.test and linked to this KingsChat account.",
    "Your pass: https://party.example/pass",
  ].join("\n"));

  // Issued in that name: it can't be changed here any more.
  const late = await api("PATCH", "/midnightparty/me", { token: grace.accessToken, body: { title: "Dr.", firstName: "Grace", lastName: "Adeyemi" } });
  assert.equal(late.status, 409);
  assert.equal(late.json.error, "pass_issued");
  assert.equal((await row("kc-grace")).title, "Pastor");
});

test("signing in again keeps the same guest, the name they gave, the pass and the message", async () => {
  const r = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "grace-code" } });
  assert.equal(r.status, 200);
  assert.equal(r.json.created, false);
  assert.equal(r.json.guest.reference, grace.guest.reference);
  assert.equal(r.json.guest.signIns, 2);
  assert.equal(r.json.guest.passStatus, "issued");
  assert.equal(r.json.guest.lastName, "Adeyemi-Cole");
  assert.equal(r.json.guest.detailsNeeded, false);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(kpFor("kc-grace").length, 1);
  assert.equal(messagesTo("kc-grace").length, 1);
});

test("/me needs a good token", async () => {
  assert.equal((await api("GET", "/midnightparty/me")).status, 401);
  assert.equal((await api("GET", "/midnightparty/me", { token: "a.b.c" })).status, 401);
  const forged = grace.accessToken.replace(/\.[^.]+$/, ".AAAA");
  assert.equal((await api("GET", "/midnightparty/me", { token: forged })).status, 401);
  const me = await api("GET", "/midnightparty/me", { token: grace.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.guest.reference, grace.guest.reference);
  assert.equal(me.json.guest.passStatus, "issued");
  assert.equal(me.json.guest.messageStatus, "sent");
  assert.equal(me.json.guest.passCode, "KP-1");
  assert.equal(me.json.guest.title, "Pastor");
  assert.equal(me.json.guest.kc_user_id, undefined);
});

test("a pass KingsPass refused is tried again by POST /pass, and the message follows once", async () => {
  kpRefuse.add("kc-john");
  const r = await join("john-code", { title: "Bro.", firstName: "John", lastName: "Okafor" });
  await until(async () => (await row("kc-john"))?.pass_status === "failed", "the refusal");
  let g = await row("kc-john");
  assert.equal(g.pass_error, "422 email: The email field is required.");
  assert.equal(g.message_status, "pending");
  assert.equal(messagesTo("kc-john").length, 0);

  const still = await api("POST", "/midnightparty/pass", { token: r.accessToken });
  assert.equal(still.status, 200);
  assert.equal(still.json.guest.passStatus, "failed");
  assert.equal(still.json.guest.passError, "422 email: The email field is required.");

  kpRefuse.delete("kc-john");
  const again = await api("POST", "/midnightparty/pass", { token: r.accessToken });
  assert.equal(again.json.guest.passStatus, "issued");
  assert.equal(again.json.guest.passError, null);
  await until(async () => (await row("kc-john"))?.message_status === "sent", "the message");
  g = await row("kc-john");
  assert.equal(g.pass_attempts, 3);
  assert.equal(kpFor("kc-john").length, 3);
  const msgs = messagesTo("kc-john");
  assert.equal(msgs.length, 1);
  assert.match(msgs[0].message.body.text.body, /Ticket holder: Bro\. John Okafor\n\nYour ticket is on KingsPass, linked to this KingsChat account\./);
  await api("POST", "/midnightparty/pass", { token: r.accessToken });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(kpFor("kc-john").length, 3);
  assert.equal(messagesTo("kc-john").length, 1);
});

test("calls at the same time issue the pass once", async () => {
  kpSlowMs = 300;
  try {
    const r = await join("tolu-code");
    const answers = await Promise.all([1, 2, 3].map(() => api("POST", "/midnightparty/pass", { token: r.accessToken })));
    for (const a of answers) assert.equal(a.json.guest.passStatus, "issued");
    await until(async () => (await row("kc-tolu"))?.message_status === "sent", "the message");
    assert.equal(kpFor("kc-tolu").length, 1);
    assert.equal(messagesTo("kc-tolu").length, 1);
  } finally {
    kpSlowMs = 0;
  }
});

test("a guest KingsPass already has counts as issued", async () => {
  kpAlready.add("kc-amaka");
  await join("amaka-code");
  await until(async () => (await row("kc-amaka"))?.message_status === "sent", "the message");
  const g = await row("kc-amaka");
  assert.equal(g.pass_status, "issued");
  assert.equal(g.pass_attendee_id, null);
});

test("the project's own KingsChat profile gets no message, and that isn't an error", async () => {
  await join("project-code");
  await until(async () => (await row("kc-project"))?.message_status === "skipped", "the skip");
  assert.equal((await row("kc-project")).message_error, "cannot_send_to_self");
  const ping = await api("GET", "/midnightparty/ping", { key: null });
  assert.equal(ping.json.guests, 5);
});

test("a bare 500 from KingsPass is asked again without the phone", async () => {
  kpCrash.set("kc-ruth", "phone");
  await join("ruth-code");
  await until(async () => (await row("kc-ruth"))?.message_status === "sent", "the message");
  const g = await row("kc-ruth");
  assert.equal(g.pass_status, "issued");
  assert.equal(g.pass_attempts, 1);
  const sent = kpFor("kc-ruth");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].fields.phone_number, "+2348000000002");
  assert.equal(sent[1].fields.phone_number, "");
  assert.equal(sent[1].fields.email, "ruth@example.test");
});

test("when KingsPass keeps answering 500, it's tried without phone, then without email, then left for Try again", async () => {
  kpCrash.set("kc-femi", "always");
  const r = await join("femi-code");
  await until(async () => (await row("kc-femi"))?.pass_status === "failed", "the refusal");
  const g = await row("kc-femi");
  assert.equal(g.pass_error, '500 {"error":true,"status":500}');
  assert.deepEqual(kpFor("kc-femi").map((k) => [k.fields.phone_number, k.fields.email]),
    [["+2348000000003", "femi@example.test"], ["", "femi@example.test"], ["", ""]]);
  assert.equal(messagesTo("kc-femi").length, 0);

  kpCrash.delete("kc-femi");
  const again = await api("POST", "/midnightparty/pass", { token: r.accessToken });
  assert.equal(again.json.guest.passStatus, "issued");
  assert.equal(kpFor("kc-femi").length, 4);
  await until(async () => (await row("kc-femi"))?.message_status === "sent", "the message");
});

test("KingsChat's names are offered whole, and KingsPass gets the title and names the guest gives", async () => {
  const mary = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "mary-code" } });
  assert.equal(mary.json.guest.firstName, "Mary Jane");
  assert.equal(mary.json.guest.lastName, "Okoro Ade");
  // One word from KingsChat: no last name to offer.
  const uche = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "uche-code" } });
  assert.equal(uche.json.guest.firstName, "Uche");
  assert.equal(uche.json.guest.lastName, null);
  assert.equal(uche.json.guest.detailsNeeded, true);

  await api("PATCH", "/midnightparty/me", { token: mary.json.accessToken, body: { title: "Sis.", firstName: "Mary Jane", lastName: "Okoro Ade" } });
  await api("PATCH", "/midnightparty/me", { token: uche.json.accessToken, body: { title: "Dr.", firstName: "Uche", lastName: "Nwosu" } });
  await until(async () => (await row("kc-mary"))?.message_status === "sent" && (await row("kc-uche"))?.message_status === "sent", "the messages");
  const pick = ({ title, firstname, lastname }) => ({ title, firstname, lastname });
  assert.deepEqual(pick(kpFor("kc-mary")[0].fields), { title: "Sis.", firstname: "Mary Jane", lastname: "Okoro Ade" });
  assert.deepEqual(pick(kpFor("kc-uche")[0].fields), { title: "Dr.", firstname: "Uche", lastname: "Nwosu" });
});

test("without MIDNIGHTPARTY_KC_MESSAGES=on, the pass is issued and no message is sent", async () => {
  delete process.env.MIDNIGHTPARTY_KC_MESSAGES;
  try {
    await join("bola-code");
    await until(async () => (await row("kc-bola"))?.message_status === "skipped", "the skip");
    const g = await row("kc-bola");
    assert.equal(g.pass_status, "issued");
    assert.match(g.message_error, /messages are off/);
    assert.equal(messagesTo("kc-bola").length, 0);
    assert.equal((await api("GET", "/midnightparty/config")).json.messages, false);
  } finally {
    process.env.MIDNIGHTPARTY_KC_MESSAGES = "on";
  }
});

test("the invitation link a guest registered by is recorded once and never changes", async () => {
  const first = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "esther-code" } });
  // Not recorded yet: shown the main link's uniform until the site says which link it was.
  assert.equal(first.json.guest.signupLink, "main");
  assert.equal(first.json.guest.signupLinkRecorded, false);
  // Guests from before the column was there count as the main link's too, and aren't recorded yet.
  assert.equal(grace.guest.signupLink, "main");
  const token = first.json.accessToken;

  assert.equal((await api("PUT", "/midnightparty/me/link", { body: { link: "gec-lec" } })).status, 401);
  const bad = await api("PUT", "/midnightparty/me/link", { token, body: { link: "vip" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, "invalid_link");
  assert.equal((await row("kc-esther")).signup_link_at, null);

  // Registered by /gec-lec.
  const gec = await api("PUT", "/midnightparty/me/link", { token, body: { link: "gec-lec" } });
  assert.equal(gec.status, 200);
  assert.equal(gec.json.guest.signupLink, "gec-lec");
  assert.equal(gec.json.guest.signupLinkRecorded, true);
  assert.equal(gec.json.guest.reference, first.json.guest.reference);
  // Later, by the main link: it stays GEC & LEC.
  const main = await api("PUT", "/midnightparty/me/link", { token, body: { link: "main" } });
  assert.equal(main.status, 200);
  assert.equal(main.json.guest.signupLink, "gec-lec");
  const back = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "esther-code" } });
  assert.equal(back.json.guest.signupLink, "gec-lec");
  assert.equal((await api("GET", "/midnightparty/me", { token })).json.guest.signupLink, "gec-lec");

  // Registered by the main link: opening /gec-lec later doesn't move them.
  const joy = await api("POST", "/midnightparty/auth/kingschat", { body: { code: "joy-code" } });
  const joyToken = joy.json.accessToken;
  const joyMain = await api("PUT", "/midnightparty/me/link", { token: joyToken, body: { link: "main" } });
  assert.equal(joyMain.json.guest.signupLink, "main");
  assert.equal(joyMain.json.guest.signupLinkRecorded, true);
  const joyGec = await api("PUT", "/midnightparty/me/link", { token: joyToken, body: { link: "gec-lec" } });
  assert.equal(joyGec.status, 200);
  assert.equal(joyGec.json.guest.signupLink, "main");
  assert.equal((await row("kc-joy")).signup_link, "main");
});
