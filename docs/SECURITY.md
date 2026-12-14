# cellar27 — Security & Limits

Single source of truth for what's enforced, where, and how to change it. The whole point of these limits is to prevent a leaked anon key, a frontend bug, or a runaway script from running up unbounded Claude API calls, which since 2026-11-17 are paid from the Max plan's monthly API credits.

## Limits at a glance

| Limit | Default | Where enforced | Resets |
|---|---|---|---|
| **Allowlist** | members-only | RLS on INSERT (`pairing_requests`, `scan_requests`) | n/a |
| **Per-user rate limit (DB)** | 100 / hour | RLS on INSERT, sliding window | rolling 60 min |
| **Per-user rate limit (watcher)** | 100 / hour | In-memory map, redundant backstop | watcher restart or rolling 60 min |
| **Concurrent in-flight** | 5 per user | DB trigger on INSERT | as requests complete |
| **Global daily ceiling** | 250 spawns/day | Watcher → atomic counter in `cellar27_watcher_metrics` | UTC midnight |
| **Request payload size** | 4 KB context, 65 KB snapshot, 4 KB image paths | DB CHECK constraints | n/a |
| **Stale-claim retry cap** | 2 retries before `error` | DB function called every 2 min | per request |
| **Email notify on limit hit** | optional, configured via `SMTP_*` env vars | Watcher [`notify.js`](../watcher/src/notify.js) | per-key cooldown (default 30 min) |

The first four are independent gates; a request must pass all of them to spawn Claude.

## Layer 1 — Allowlist

**Where:** `cellar27_allowed_users` table + RLS policies on `pairing_requests` / `scan_requests` ([`supabase/migrations/0004_security_p0_p1.sql`](../supabase/migrations/0004_security_p0_p1.sql)).

**Effect:** A signed-in user whose id isn't in the table gets `new row violates row-level security policy` on every request insert.

**To add a user:**

```sql
insert into cellar27_allowed_users(user_id, note)
select id, email from auth.users where email = 'someone@example.com';
```

(Run as `service_role` — the table has no INSERT policy for `authenticated`.)

**To remove a user:** `delete from cellar27_allowed_users where user_id = '...';`

## Layer 2 — Per-user rate limit (DB)

**Where:** `cellar27_check_rate_limit(p_user_id, p_max=100, p_window_minutes=60)` invoked from the same RLS `WITH CHECK` clause as the allowlist. Default raised from 20 → 100 in [`0005_security_tune.sql`](../supabase/migrations/0005_security_tune.sql) so a normal bulk-add session doesn't bottleneck.

**Effect:** 101st combined pairing+scan insert in any rolling 60-minute window fails RLS.

**To tune:** edit the function defaults and re-run:

```sql
create or replace function cellar27_check_rate_limit(
  p_user_id uuid, p_max int default 50, p_window_minutes int default 60
) returns boolean
language sql stable security definer set search_path = public as $$
  select (
    (select count(*) from pairing_requests where user_id = p_user_id
       and created_at > now() - make_interval(mins => p_window_minutes))
    +
    (select count(*) from scan_requests where user_id = p_user_id
       and created_at > now() - make_interval(mins => p_window_minutes))
  ) < p_max;
$$;
```

**To temporarily disable** (e.g. bulk inventorying): replace the body with `select true;`. Restore by re-running migration `0004` or pasting the original definition above.

**Index used:** `pairing_requests_user_created_idx` and `scan_requests_user_created_idx` on `(user_id, created_at desc)` — keeps the count fast.

## Layer 3 — Concurrent in-flight cap

**Where:** `enforce_pending_request_cap` and `enforce_pending_scan_cap` triggers ([`supabase/migrations/0002_lockdown.sql`](../supabase/migrations/0002_lockdown.sql)).

**Effect:** 6th simultaneous request whose `status` is `pending` or `picked_up` raises `Too many pending …` and the insert fails. Cap is per-user, per-table.

**To tune:** edit the `cap int := 5;` constant in the trigger function and replace it. The frontend's multi-bottle scan queue UI also gates the "Scan label" button at this same number — search `MAX_IN_FLIGHT` in [`docs/js/app.js`](js/app.js) and update both.

## Layer 3b — Per-user rate limit (watcher in-memory)

**Where:** [`watcher/src/policy.js`](../watcher/src/policy.js) — sliding-window `Map`. Redundant with the DB rate limit; this is the defense-in-depth backstop for cases where the DB layer is bypassed (e.g., service_role inserting on behalf of a user).

**What it's keyed on:** `user_id` for owner requests, `share:<link_id>` for guest ones. Guest requests are inserted with `user_id` = the owner (that's how the SECURITY DEFINER RPC works), so keying purely on `user_id` meant a guest with a 50-quota link could spend half the host's own hourly budget. Migration 0009 states guests are intentionally on a separate budget; keying per-link is what makes that true at this layer too. The allowlist check still runs against the real `user_id` — the owner is the one who has to be authorized.

**Retries don't double-charge:** a row the stale-claim sweep returns to `pending` is re-processed with `record: false`, so two timeouts on one request consume one slot rather than three. The daily ceiling still charges each retry, and should — that counter measures actual `claude` spawns.

**Effect:** Watcher refuses to spawn Claude for the user past the limit; marks the request `status='error'` with `error_message='policy: rate limit: N/M requests in last hour'`.

**To tune:** set `WATCHER_RATE_LIMIT_PER_HOUR=200` in [`watcher/.env`](../watcher/.env.example) and restart the watcher.

**To clear immediately:** restart the watcher (the in-memory map starts fresh).

## Layer 4 — Global daily Claude ceiling

**Where:** Watcher calls `cellar27_try_record_spawn(p_max)` ([`supabase/migrations/0004_security_p0_p1.sql`](../supabase/migrations/0004_security_p0_p1.sql)) immediately before every Claude API call (the name dates from when each call was a spawned `claude --print` process). Counter lives in `cellar27_watcher_metrics(metric_date, spawn_count)`.

**Effect:** First call past `p_max` returns false; watcher sets the request `status='error'` with `error_message='Daily AI capacity reached…'` and skips the spawn. Counter is **global across all users**.

**To tune:** `MAX_CLAUDE_CALLS_PER_DAY` in [`watcher/.env`](../watcher/.env.example), default 100. Change + restart the watcher (see [`watcher/README.md`](../watcher/README.md)).

**To inspect today's count:**

```sql
select * from cellar27_watcher_metrics where metric_date = current_date;
```

**To reset today's count to zero** (e.g. after raising the env var mid-day):

```sql
update cellar27_watcher_metrics set spawn_count = 0 where metric_date = current_date;
```

## Layer 5 — Payload size CHECK constraints

[`supabase/migrations/0002_lockdown.sql`](../supabase/migrations/0002_lockdown.sql) and [`0003_scan_multi_image.sql`](../supabase/migrations/0003_scan_multi_image.sql).

| Column | Cap |
|---|---|
| `pairing_requests.context` | 4096 bytes (jsonb text) |
| `pairing_requests.cellar_snapshot` | 65536 bytes |
| `scan_requests.context` | 4096 bytes |
| `scan_requests.cellar_snapshot` | 65536 bytes |
| `scan_requests.image_paths` | 4096 bytes (1–4 paths for `add`/`pour`, exactly 0 for `enrich`) |
| `bottles.producer` | 200 chars |
| `bottles.notes` | 4000 chars |
| `bottles.storage_location` | 200 chars |
| `bottles.details` | 8192 bytes |

A 5 MB blob can't make it into the request row.

**Don't raise the `context` cap to make a feature fit.** If a request type needs more than 4 KB of context, have the watcher fetch it server-side with the service key instead of shipping it inline — `scan_requests` does this for the `enrich` intent (`context.bottle_id` → `bottles` row) and `pairing_requests` does it for `flight_plan` / `flight_guest` (`context.planned_flight_id` → `planned_flights` row). The cap exists to bound *user-supplied* payloads; app-generated data belongs behind a row lookup, not in the request.

## Layer 6 — Stale-claim sweep

`cellar27_sweep_stale_claims(p_timeout_minutes=10, p_max_retries=2)` runs every 2 min from the watcher (and once on startup). Rows stuck in `status='picked_up'` past the timeout get reset to `pending` for up to 2 retries; on the 3rd they're marked `error` so the phone stops spinning.

`claimed_by` (hostname) and `retry_count` columns are added to both request tables for visibility.

## Layer 8 — Guest access to private Storage objects

**Where:** Edge Function [`supabase/functions/guest-label`](../supabase/functions/guest-label/index.ts).

`bottle-labels` is private (`public = false`) and every Storage policy on it is `to authenticated` scoped to `(storage.foldername(name))[1] = auth.uid()::text`. An anonymous share-link guest matches none of them, so it can neither read an object nor create a signed URL. That's the intended posture and it stays.

Guest label photos go through an Edge Function instead, which with the service key:

1. Resolves the share token against `share_links` using the same `revoked_at is null and expires_at > now()` predicate as the share RPCs, so photos stop resolving at the exact moment the rest of the link does.
2. Confirms the requested bottle belongs to **that link's owner**. Without this a valid token could read any bottle photo in the database.
3. Returns a signed URL with a 600s TTL.

The share RPCs still withhold `label_image_path` alongside the other owner-private fields, so the path isn't available as reusable data. It *is* embedded in the signed URL itself — that's unavoidable with Supabase signing — but knowing it grants nothing: the bare path 400s, the public-object route 400s, an anon-key read is refused by Storage RLS, and a signature can't be replayed against a different object. All four were verified against the deployed function.

**That "knowing the path grants nothing" claim depends on Layer 10.** All four checks above ask what an *anonymous* holder of the path can do. The watcher is a second holder of the service key, and it used to fetch whatever path a `scan_requests` row named — so anyone with an account could take a path out of a guest photo URL and have it read back to them. The predicate that closes it is in Layer 10; don't weaken one of these without re-reading the other.

**Throttle:** 60 requests per minute per token, returning 429 with `Retry-After`. Opening a bottle modal costs one request, so a real visit sits far below it.

The counter is a row in `cellar27_guest_label_hits`, incremented atomically by `cellar27_guest_label_allow()` ([`0019`](../supabase/migrations/0019_guest_label_rate_limit.sql)) — same shape as the watcher's daily ceiling.

**It has to be in Postgres, and this was learned the hard way.** The first version kept the counter in a module-level `Map` inside the Edge Function. Measured against the deployed function, it did nothing whatsoever: 80 sequential requests and then 100 concurrent requests with a single token produced **zero** 429s. Supabase hands each invocation a fresh isolate, so the Map never accumulates. An in-process counter cannot rate limit a process that doesn't persist. If you ever move this counter back into the function, re-run that test before believing it works:

```
for i in $(seq 1 80); do curl -s -o /dev/null -w "%{http_code}\n" \
  "$SUPABASE_URL/functions/v1/guest-label?token=probe&bottle_id=00000000-0000-0000-0000-000000000000" \
  -H "Authorization: Bearer $SUPABASE_ANON_KEY"; done | sort | uniq -c
```

Expect 429s after the 60th. All-403 means the limit is not in effect.

**Fails open.** If the RPC is missing or errors, the request is served rather than blocked — a guest mid-tasting shouldn't lose photos because a migration lagged. So the limit is real only once `0019` is applied; `scripts/verify-migrations.mjs` checks that. Revoking the share link remains the actual cutoff.

Revisit all of this if the endpoint ever returns something more sensitive, or lets guests *write* to Storage.

`bottle_id` is validated as a UUID before use, so a malformed value gets a 400 rather than a 500 from a failed cast in Postgres.

Remember this function deploys separately — see the deploy section in [README.md](../README.md). Committing a change here does not ship it.

## Layer 9 — Model containment (untrusted text → Claude API call)

**Where:** [`watcher/src/render.js`](../watcher/src/render.js) (input handling) and [`watcher/src/claude.js`](../watcher/src/claude.js) (the call itself).

Every prompt the watcher sends contains free text somebody typed, and the answer goes back to whoever asked. The text is not always the owner's: `cellar27_share_create_pairing_request` is granted to `anon`, so anyone holding a share link can put up to 4 KB of their own words into `dish` / `notes` / `food` and have it rendered into the prompt.

Two independent layers, because escaping alone does not solve prompt injection:

**1. The input is framed as data.** `oneLine()` collapses newlines (the actual leverage — they're what let injected text open a `## Task` heading, close a ```` ```json ```` fence, or start a new frontmatter block), strips backticks, and caps length. `guard()` wraps the result in `«…»`. Table cells get pipes escaped. Prior sommelier narrative — which can carry a guest's phrasing forward into a promoted planned flight — is blockquoted with fences and headings neutralized rather than inlined. `UNTRUSTED_INPUT_RULE`, appended to every task, tells the model that guarded spans are data and to disregard anything in them that tries to redirect it.

**2. The model has nothing to reach.** Each request is one Messages API call with **no `tools`**, so the model can only return text: no file to read, no command to run, no network to call out to. The prompt holds no secret to repeat either (the API key is a request header, never prompt text), and nothing the model writes can attach its answer to a different request, because the watcher holds the claimed row for the duration of the call. What a successful injection can still do is change the words in the answer, which go back to the person who sent it; layer 1 is what limits that, and the output checks (on-hand picks, `matched_bottle_id` ownership) limit what the answer can point at.

One thing the watcher does with model text after the call: for a soundtrack (a music-only request the owner taps for, "Add music" on an answer or plan or "Music for this bottle", or an older app build's ask with "Include music" ticked; never a guest's ask through a share link, and only when `YOUTUBE_API_KEY` is set), [`watcher/src/youtube.js`](../watcher/src/youtube.js) sends each suggestion's artist and title, URL-encoded and capped at 200 characters, as a YouTube Data API search query. The model still reaches nothing: it influences a search string, and only the top result's video id comes back, checked against `^[A-Za-z0-9_-]{11}$` in the watcher and again in the app before it goes into an embed URL. An id the model wrote itself is deleted, never used. In the app, the player is a `youtube-nocookie` iframe (CSP `frame-src`), with no YouTube script in the page.

Until 2026-11-17 this layer was `claude --print --tools Read,Write` run in the bridge folder, which kept `watcher/.env` out of an injected agent's reach. With no tools there is no reach to restrict.

**Verifying it:** the only `messages.create` call is in `claude.js`, and its request has no `tools` key. `grep -n "tools" watcher/src/claude.js` should find comments only.

**If you add tools to that call,** re-read this section first. A tool that reads files, runs commands or reaches the network restores the exfiltration path this layer exists to close: read `watcher/.env`, put the service-role key in the Narrative, and `cellar27_share_get_response` hands it to the guest who sent the injection.

## Layer 10 — Ownership predicates on service-role reads

**Where:** [`watcher/src/index.js`](../watcher/src/index.js) and `isOwnedStoragePath()` in [`watcher/src/policy.js`](../watcher/src/policy.js).

The watcher connects with `SUPABASE_SERVICE_ROLE_KEY`. That key bypasses RLS — that is what it's for, and it's why the watcher can serve a guest request under the host's identity at all. The consequence is easy to forget: **every read the watcher performs on an identifier the client chose needs its own `user_id` predicate, because there is no policy behind it.**

Three reads take a client-supplied id. All three are scoped to the requesting row's `user_id`:

| Read | Client-supplied id | Scope |
|---|---|---|
| `planned_flights` (hydrating `flight_plan` / `flight_guest`) | `context.planned_flight_id` | `.eq('user_id', row.user_id)` |
| `bottles` (the `enrich` scan intent) | `context.bottle_id` | `.eq('user_id', claimed.user_id)` |
| Storage `bottle-labels` objects | `scan_requests.image_paths` | `isOwnedStoragePath(path, claimed.user_id)` |

Without them, an authenticated user could name another user's id, have the row's contents rendered into their own agent prompt, and read the answer back off their own response row — which their RLS policy legitimately allows, because the response really is theirs.

`isOwnedStoragePath` is stricter than an equality check, because a path is a string rather than a uuid: exactly one leading segment equal to the requester's uuid, at least one segment after it, no `..`, no backslashes, no empty or `.` segments. A scan naming a path outside the requester's prefix is refused outright (`status='error'`) rather than partially processed — a mismatch means a bug or an attempt, and neither deserves a best-effort scan.

For `flight_guest` the scope is the *host's* `user_id`, which is correct: guest-originated rows are inserted with `user_id = owner` by `cellar27_share_create_pairing_request`, and the plan belongs to the host. Note that RPC also restricts guests to `pairing` / `flight` / `drink_now`, so a guest cannot reach the planned-flight hydration path at all.

**If you add a read to the watcher keyed on anything the client sent, scope it.** The absence of an RLS error is not evidence that it's safe here — there will never be one.

## Common bypass / one-shot cookbook

- **"I need to bulk-scan 50 bottles right now":** raise the rate limit ceiling or replace the function body with `select true;` (see Layer 2). Restore when done.
- **"Daily AI capacity reached":** bump `MAX_CLAUDE_CALLS_PER_DAY`, restart watcher, and `update cellar27_watcher_metrics set spawn_count = 0 where metric_date = current_date;` if you want today's accounting cleared.
- **"Too many pending scans (5)":** rare with the multi-bottle queue UI which already gates at 5; if hit, wait for one to complete (`status` flips to `completed` or `error` quickly) or tune the trigger constant.
- **A user got compromised:** `delete from cellar27_allowed_users where user_id = '...';` is the quickest cut.

## Layer 7 — Email notification on limit hit

**Where:** Watcher [`src/notify.js`](../watcher/src/notify.js), called from `index.js` on policy denial and daily-ceiling refusal.

**Effect:** Sends a plain-text email summarizing the limit hit + the SQL/env tweaks needed to grant more. Per-key cooldown so a runaway loop hitting the same limit can't flood your inbox.

**To enable:** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `NOTIFY_FROM`, `NOTIFY_TO` in [`watcher/.env`](../watcher/.env.example). Gmail with an App Password (Account Settings → Security → 2FA → App passwords) works; so do Resend / Mailgun / SES SMTP. Leave any blank to disable.

**Cooldown:** `NOTIFY_COOLDOWN_MS` (default 30 min) per limit-key.

This is intentionally informational only — no clickable approve / deny in the email. With the limits raised in v0.8, hitting them should be rare and worth investigating manually rather than rubber-stamping.

## Verification

[`scripts/security-smoke-test.mjs`](../scripts/security-smoke-test.mjs) — exercises all four spawn-gating gates (allowlist predicate, DB rate limit, in-flight cap trigger, daily ceiling) without spawning Claude. Run with the watcher stopped:

```
SMOKE_TEST_USER_ID=<a real auth.users uuid> node scripts/security-smoke-test.mjs
```

Reads `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` from `watcher/.env` if present. Re-uses `@supabase/supabase-js` from `watcher/node_modules` so it has no install of its own. Cleans up its own seed rows on exit.
