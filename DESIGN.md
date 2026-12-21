# Design notes

How the pipeline stays correct when things go wrong, and — the part that matters
most for real money — the failure model, including what it does **not** handle.

## The shape

This diagram, the next two sections and the failure-model table describe the memory path
(`handler.ts`). The Postgres path is described in its own section below.

```mermaid
flowchart TD
  A["POST /webhooks/payments<br/>(raw body)"] --> V{verify signature<br/>t + HMAC, constant-time}
  V -- no --> R401[401, nothing claimed]
  V -- yes --> P{parse + validate}
  P -- bad --> R400[400]
  P -- ok --> C{claim event id<br/>check + insert, atomic}
  C -- seen --> R200dup["200 duplicate, no work"]
  C -- new --> S1["step: crm_upsert<br/>(retry w/ backoff)"]
  S1 -- ok --> S2["step: chat_alert<br/>(retry w/ backoff)"]
  S1 -- retries exhausted --> DL["dead-letter + 202"]
  S2 -- ok --> DONE["mark done, 200"]
  S2 -- retries exhausted --> DL
  DL -. replayDeadLetter .-> S1
```

## Exactly-once *effects* on an at-least-once channel

A provider retries until it gets a 2xx, so the same event arrives more than once.
Two mechanisms make the effects happen once under redelivery and failed calls
(the exceptions, a crash mid-processing and a chat post whose reply is lost or late,
are in the failure model below):

1. **Claim.** The first delivery inserts an event record; the check and the insert
   are one synchronous block, so two simultaneous deliveries cannot both win (the
   database equivalent is a unique key with `INSERT … ON CONFLICT DO NOTHING`). A
   later delivery gets `200 duplicate` and runs nothing.
2. **Per-step checkpoints.** The two side effects — `crm_upsert`, then
   `chat_alert` — are recorded as they succeed. A replay skips the steps already
   marked, so a half-finished event finishes instead of starting over.

## The crash window, and why step order is deliberate

There is a gap between an effect succeeding and its checkpoint being written:

```
await withRetry(() => perform(step, event));  // the side effect happened
deps.store.markStep(event.id, step);          // <-- a crash here loses the checkpoint
```

If the process dies in that gap, the step is *not* recorded, so a later replay
runs it again. That means **every step must be safe to run twice**:

- `crm_upsert` is idempotent — it is keyed on the customer email, so a second
  upsert with the same data is a no-op on the CRM side. (Only the *same* data:
  replaying an older event after a newer one sets the older payment; see below.)
- `chat_alert` is **not** idempotent — posting the same message twice posts it
  twice. So it is deliberately ordered **last**: the only step that can double on a
  crash is the cheapest to double (a duplicate chat line, not a duplicate CRM
  write). A production version would give the chat post its own idempotency key so
  even that can't double.

So the rule is: idempotent, expensive effects first; the non-idempotent, cheap one last.

## Dead-letter, and why it answers 202

When an outbound call exhausts its retries, the event, the failing step, the
attempt count and the last error are recorded, and the webhook returns **202**, not
a 5xx. A 5xx would make the provider resend the event — but the event is already
*ours*: it is recorded and replayable. Asking for a resend would only create a
second copy of work we already own. A person (or a sweep) calls
`replayDeadLetter(eventId)`, which resumes from the failed step.

## Retries

`withRetry` tries up to `attempts` times with exponential backoff (sleep is
injected, so tests run instantly and assert the exact schedule). An error marked
`PermanentError` — a 400, an auth failure — is not retried; it dead-letters on the
first try, because retrying it would only waste time. Each attempt is also cut off
after `attemptTimeoutMs` (default 10 s), which counts as a failed attempt.

## Signatures

`t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. The timestamp is inside the
signed material, so an old delivery cannot be replayed with a fresh header; the
check rejects anything outside a ±300s window, compares in constant time, and
accepts several `v1` values so a secret can be rotated without dropping events. It
runs on the **raw received bytes** — the body is never re-serialised before
verification, because re-serialising would change the bytes and break the HMAC.

## Failure model — and what this does NOT handle

| Failure | Handled by |
|---|---|
| Forged / tampered / missing / stale-timestamp request | Signature check; nothing is claimed |
| Duplicate or concurrent delivery | Atomic claim → `200 duplicate` |
| Outbound call that never answers | Cut off after `attemptTimeoutMs` (default 10 s) and counted as a failed attempt |
| Transient outbound failure (timeout, 503) | Retry with backoff (a chat post that was delivered but timed out is posted again; see below) |
| Permanent outbound failure (400, auth) | Dead-letter on first try |
| Half-finished event (CRM ok, chat failed) | Per-step checkpoints; replay skips CRM |

What it does **not** handle:
- **An old event replayed after a newer one.** The upsert carries no event time,
  so replaying an older dead letter sets the CRM's last payment back to the older
  amount. Sending `created` and keeping the newest on the CRM side would fix it.
- **A signed event that fails validation.** It gets a 400 and is not stored; the
  provider's own dashboard is the only place it shows up.
- **A restart (memory path).** The record of handled events is in memory, so after a
  deploy a provider retry of an already-handled event runs it, and alerts, again. The
  Postgres path keeps the record in the database (below).
- **A lost or late chat response.** If the chat API received the post but no response
  arrived within the limit, the retry posts it again, so the alert can appear once per
  attempt, and again on a replay. Retrying is right for the CRM upsert (idempotent) but
  not for the chat post, which has no idempotency key here.

- **Durability (memory path).** The store is in memory, so a restart loses
  everything. The Postgres path is the durable version.
- **A mid-processing crash orphans the event (memory path).** If the process dies
  after claiming but before finishing, the record is stuck in `processing`, and a
  provider retry is acknowledged as a duplicate, so the work is never completed *and*
  never retried. The Postgres path closes this, provided its `drainPending()` runs on a
  schedule: see below.
- **A non-idempotent step can double on a crash** (the chat alert — see above);
  closing that fully needs a per-message idempotency key on the chat side.
- **Volume.** Steps run inline, one event at a time, one event type. At higher
  volume a queue and workers replace the inline calls; the per-step checkpoint
  model carries over unchanged.

## The Postgres path: claim and outbox in one transaction

`src/pg-pipeline.ts` uses [exactly-once-webhooks](https://github.com/joshuavivo/exactly-once-webhooks)'
Postgres store for the claim. Its `run(eventId, effect)` opens a transaction, inserts the
idempotency key (a second delivery of the same id waits on that row and then reads it as a
duplicate), runs the effect with the transaction's client, marks the key done and commits.

The effect here does **database writes only**: the event row and one outbox row per step. That is
the rule the library states for itself: an external call can't join a database transaction, so
it is written down as a row and sent afterwards. If the effect (or the COMMIT) fails, the key,
the event row and the outbox rows all roll back together, and the provider's retry starts clean.
So there is no state in which the event is claimed but its work is not recorded. A crash
after the commit leaves outbox rows that `drainPending()` sends; this repo provides that
function but doesn't schedule it.

After the commit, the calls are sent from the outbox:

```
UPDATE crm_outbox
SET status = 'sending', lease_until = now() + <lease>, lease_token = gen_random_uuid()
WHERE event_id = $1 AND step = $2
  AND (status = 'pending' OR (status = 'sending' AND lease_until < now()))
RETURNING lease_token
```

- A sender takes a row with that update and makes the call with the usual retry and backoff.
  No transaction or row lock is held during the call. The lease marks the row as taken.
- **Fencing.** The sender then marks the row `sent` (or `dead_lettered`) with
  `... AND status = 'sending' AND lease_token = <its token>`. If its lease ran out and another
  sender took the row, the token no longer matches, nothing is written, and this sender stops.
  Without this, a sender that stalled past its lease could overwrite the other sender's `sent`
  with `dead_lettered`, and a replay would then repeat calls that had already gone out.
- Steps go in order. If the CRM row is held by another sender, the chat row is left alone, so
  the alert never goes out before the CRM write has been marked sent.
- Retries exhausted: a row in `crm_dead_letters` and the step marked `dead_lettered`, in one
  transaction, only while the token is current. `replayDeadLetter` sets it back to `pending`
  and sends again; steps already marked `sent` are skipped.
- `drainPending()` sends every event with a row that is `pending`, or `sending` with an expired
  lease, and skips events that have a dead-lettered step (those wait for a replay). One event's
  failure goes to `onDrainError` and doesn't stop the rest.
- Times: leases use the database clock (`now()`); `received_at` and a dead letter's `at` use
  the injected `deps.now()`, like the memory path.

What this does not fix: the calls themselves are at-least-once. A sender that dies after the
call went out but before marking the row `sent` leaves a `sending` row; once its lease
expires, another sender repeats the call. For the CRM upsert (keyed on email) that is
harmless. For the chat post it is the duplicate-alert gap above, which needs an idempotency
key on the chat side. The lease (`leaseMs`, default 60 s) should also outlast the longest a
step can take: `attempts` × `attemptTimeoutMs` plus the backoff waits. If it doesn't, a slow sender's step is taken over while its call is still in
flight. The token check keeps the outcome consistent, but the call has gone out twice.

## Testing

`test/` runs under `node:test` and typechecks under `strict` TypeScript in CI on Node 22
and 24. The memory-path tests need no services. The 21 Postgres tests run when
`DATABASE_URL` is set. CI provides a Postgres 16 service and sets `REQUIRE_POSTGRES=1`, so a
missing database fails the run instead of skipping it. The crash tests use a pool whose
COMMIT fails once after the outbox rows are written (before the commit, or after it with the
reply lost); the stalled-sender tests use a CRM call that outlives a 50 ms lease. Two of them
hold the sender that took over inside its own call when the late call returns, which is the
only case where the lease token, and not the `sending` status, is what stops the late sender.

The suite was checked by *removing* each safeguard (the step skip, the de-duplication, the
signature check, the backoff, and on Postgres the single-transaction claim and the
lease-token check) one at a time and confirming the matching tests turn red. For the lease
token that means removing only `AND lease_token = $3` from the "mark sent" update and from the
dead-letter update, keeping the status condition. The two earlier stalled-sender tests do not
notice that (the takeover has finished, so the status alone stops the late sender); the two
tests with the new holder still mid-call do.
