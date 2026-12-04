# Midnight Party API

The service behind the invitation site for *The New Jerusalem: Dec 6th Midnight Party
Celebration* (New Media Ministries). A guest accepts with KingsChat; this service keeps them in
the `midnightparty` database, issues their pass on KingsPass (event 1984, ticket 2624 "Dec 6th
Midnight Party"). Guests get no KingsChat message; one can be turned on
(`MIDNIGHTPARTY_KC_MESSAGES=on`).

Code: `routes/midnight_party.js`. Database: `midnightparty` on the main Postgres server
(102.219.189.166). Its tables, `guests` and `settings`, are made on first use. Tests:
`node --test test/midnight_party.test.js` (needs a local Postgres; stand-ins play KingsChat and
KingsPass).

## Settings (.env)

| Variable | |
| --- | --- |
| `MIDNIGHTPARTY_DATABASE_URL` | `postgres://midnightparty:PASSWORD@localhost:5432/midnightparty`: the database's own user, `midnightparty` (not a superuser; it owns `guests`). Use `localhost` on the database server itself, else `102.219.189.166` from a host its `pg_hba.conf` lets in. Unset: the shared `PCO_FN_DB_*` settings with the database `midnightparty` |
| `MIDNIGHTPARTY_KC_CLIENT_ID` | The site's KingsChat client (default `9b8f955e-bdf8-4e8c-aa65-c99a93a5dc5a`) |
| `MIDNIGHTPARTY_KC_API_KEY` | The api-key of that KingsChat project: sent when reading profiles, and, if messages are on, the message goes out as the project's own KingsChat profile with it |
| `MIDNIGHTPARTY_KC_MESSAGES` (off) | `on` sends guests the KingsChat message below once their pass is issued. Off, none is sent (`skipped`) |
| `MIDNIGHTPARTY_SITE_URL` | The invitation site, e.g. `https://midnightparty.example`: the link in the message and `/config`'s `redirectUri` |
| `MIDNIGHTPARTY_KINGSPASS_URL` (`https://kingspass.org`) | The KingsPass server (with or without `/api`). Passes are added at `/api/public/attendeewithkcuserid` |
| `MIDNIGHTPARTY_KINGSPASS_EVENT_TOKEN` | The event's KingsPass token, sent as `X-EVENT-TOKEN`. Without it no pass can be issued (`passStatus: failed`) |
| `MIDNIGHTPARTY_KINGSPASS_TICKET_ID` (2624) | The ticket each guest gets |
| `MIDNIGHTPARTY_API_KEY` | When set, every call but `/midnightparty/ping` must send it as `x-api-key`. The site sends it from its own server |
| `MIDNIGHTPARTY_TOKEN_SECRET` | Signs access tokens (unset: one is made once and kept in `settings`) |
| `MIDNIGHTPARTY_ACCESS_TTL_SECONDS` (2592000, 30 days) | How long a sign-in lasts |
| `MIDNIGHTPARTY_KC_TOKEN_URL`, `MIDNIGHTPARTY_KC_PROFILE_URL`, `MIDNIGHTPARTY_KC_MESSAGES_URL` | KingsChat's APIs; the tests point them at a stand-in |

## Authentication

| Header | Purpose |
| --- | --- |
| `x-api-key` | The app key, when `MIDNIGHTPARTY_API_KEY` is set (not for `/midnightparty/ping`) |
| `Authorization: Bearer <accessToken>` | The signed-in guest |

```
POST /midnightparty/auth/kingschat   { "code": "<KingsChat's one-time code>" } | { "accessToken": "<KingsChat token>" }
```

The site sends guests to `https://accounts.kingschat.online/log-in?clientId=<client id>`.
KingsChat posts its code back to the site's `/auth/kingschat/callback`, and the site posts it
here. This service swaps the code for a KingsChat token, reads the profile, and saves the
guest. A second sign-in updates the same guest, matched by KingsChat's `profile.id`.

```json
{ "status": true, "accessToken": "<JWT, 30 days>", "expiresIn": 2592000, "created": true, "guest": { … } }
```

As on the LoveWorld Expo, the pass is issued in the name the guest gives: their title, first name
and last name (`PATCH /midnightparty/me`). Until they have, `guest.detailsNeeded` is true and
nothing goes to KingsPass. The first and last name start as KingsChat's. Once the guest has given
their name, a sign-in issues the pass (then the message, if on), straight after and in the
background. A guest whose pass and message are already settled is left alone. There is no
refresh token: once the access token runs out, the guest signs in with KingsChat again.

## Responses

Success: `{ "status": true, … }`. Failure: `{ "status": false, "error": "<code>", "message": "<for people>" }`.

| Error | HTTP | When |
| --- | --- | --- |
| `unauthorized_api_key` | 401 | Missing or wrong `x-api-key` |
| `no_token` / `invalid_token` / `guest_not_found` | 401 | Sign-in: no token, a bad or expired one, or a guest no longer in the database |
| `missing_code`, `kc_exchange_failed`, `kc_profile_failed` | 400, 502, 502 | KingsChat |
| `missing_details` | 400 | `PATCH /me` without all of title, first name and last name |
| `pass_issued` | 409 | `PATCH /me` after the pass is issued: KingsPass has it in that name |
| `invalid_link` | 400 | `PUT /me/link` with a link other than `main` or `gec-lec` |
| `internal_error` | 500 / 503 | The database (503: `MIDNIGHTPARTY_DATABASE_URL` isn't set and neither is `PCO_FN_DB_PASSWORD`) |

## Endpoints

| Call | |
| --- | --- |
| `GET /midnightparty/ping` | Alive; the number of guests (no app key) |
| `GET /midnightparty/config` | `{ kingschat: { clientId, loginUrl, redirectUri }, event: { name, title, organiser, startsAt, dateLabel, kingsPassTicketId }, messages }` |
| `POST /midnightparty/auth/kingschat` | Above |
| `GET /midnightparty/me` | `{ guest }` |
| `PATCH /midnightparty/me` | `{ title, firstName, lastName }`, all three (title up to 40 characters, names up to 80; the site offers the Expo's titles). Saves the name the pass is issued in, issues the pass in the background, and answers `{ guest }`. Can be changed until the pass is issued |
| `PUT /midnightparty/me/link` | `{ link: "main" \| "gec-lec" }`: the invitation link the guest registered by (below). Only the first is kept; later calls answer the guest unchanged. Answers `{ guest }` |
| `POST /midnightparty/pass` | Issues the guest's pass if it isn't out yet and they've given their name, then answers `{ guest }`. If a sign-in is already issuing it, this waits for that. A pass KingsPass refused is tried again; `guest.passError` says why it was refused. Safe to call again |

The guest:

```json
{ "id": 1, "reference": "NJ-4K7Q2M", "username": "graceguest", "name": "Grace Adeyemi",
  "title": "Pastor", "firstName": "Grace", "lastName": "Adeyemi", "detailsNeeded": false, "signupLink": "main", "signupLinkRecorded": true,
  "email": "grace@example.com", "phone": "+234…", "avatar": "https://…", "createdAt": "…", "lastSignInAt": "…", "signIns": 2,
  "passStatus": "pending | issued | failed", "passTicketId": "2624", "passAttendeeId": "…", "passCode": "…", "passError": null, "passIssuedAt": "…",
  "messageStatus": "pending | sending | sent | failed | skipped", "messageSentAt": "…" }
```

## The invitation links

The site has two invitation links, and shows each guest the uniform for theirs:

- `main`, the site's own address: Regional and Zonal Pastors and staff members, who wear the staff
  costume.
- `gec-lec`, the site's `/gec-lec`: GEC and LEC, who wear their own costume. The site remembers in
  the browser that the guest opened that link.

The first time the guest opens their pass, right after they register, the site sends
`PUT /me/link` with the link they came by. That is recorded once (`signupLinkRecorded` turns true)
and never changes after, whichever link the guest signs in by later. Until it's recorded,
`signupLink` is `main`. Guests from before links were recorded have theirs recorded the next time
they open their pass; any the site had already recorded as `gec-lec` keep it.

`guests.signup_link` keeps the link, and `guests.signup_link_at` when it was recorded.

## The pass and the message

- **The pass.** It waits until the guest has given their title and name. Their row is held
  (`SELECT … FOR UPDATE`) while the pass is issued, so a sign-in and the site's `POST /pass`
  arriving together issue it once.
  - KingsPass gets `title`, `firstname` and `lastname` as the guest gave them (whole, as the Expo
    sends them), `email`, `phone_number`, `ticket_id` and `kcuserid` (KingsChat's `profile.id`),
    as a plain form (`application/x-www-form-urlencoded`) with only the `X-EVENT-TOKEN` header.
  - If KingsPass answers a bare 500, it's asked again without the phone, then without the email
    as well. Each answer is logged (`[midnightparty] KingsPass attendee …`). Any other refusal is
    final until the next try.
  - A KingsPass answer saying the guest is "already registered" counts as issued.
  - KingsPass's whole answer is kept in `guests.pass_response`, and `pass_attempts` counts the tries.
- **The message.** Off unless `MIDNIGHTPARTY_KC_MESSAGES=on`. When on, it goes out once the pass
  is issued. The row is claimed (`sending`) first, so it is sent once.
  - A message that failed is tried again the next time the guest signs in or the site asks for
    their pass.
  - `skipped`: no api-key, messages off, or the guest is the project's own KingsChat profile.

  ```
  🎟️ Your pass to The New Jerusalem: Dec 6th Midnight Party Celebration is confirmed!

  Reference: NJ-4K7Q2M
  Date: Sunday, 6 December 2026
  Ticket holder: Pastor Grace Adeyemi

  Your ticket is on KingsPass, issued to grace@example.com and linked to this KingsChat account.
  Your pass: <MIDNIGHTPARTY_SITE_URL>/pass
  ```

## The website

The Next.js site (midnightparty) calls this service only from its own server, with
`MIDNIGHTPARTY_API_URL` (this service up to `/midnightparty`, e.g.
`https://nmt.loveworldapis.com/api/midnightparty`) and `MIDNIGHTPARTY_API_KEY`. The guest's
access token lives in an HttpOnly cookie on the site; nothing here is called from the browser.
