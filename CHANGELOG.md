# Changelog

Notable changes. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- `npm run demo` (`examples/demo.ts`), with a test that pins its output.
- The README opens with a recording of the demo; the detail is folded below it.
- **A Postgres path (`src/pg-pipeline.ts`, `schema.sql`).** The claim goes through
  [exactly-once-webhooks](https://github.com/joshuavivo/exactly-once-webhooks)' Postgres store,
  and the event row and one outbox row per step commit in the same transaction. Nothing
  outbound happens inside it; the calls are sent from the outbox afterwards, in order, under a
  lease whose token fences late writers, with the existing retry and dead-letter rules. This
  closes two of the three gaps the README listed, provided `drainPending()` runs on a
  schedule (this repo provides it but doesn't schedule it): a crash mid-processing (the claim
  and the work commit together or not at all) and a restart (the record is in Postgres). A
  chat post whose reply is lost can still repeat; that gap stays in Limits. 17 tests against
  a real Postgres, run in CI with no skips. The memory path is unchanged and imports nothing
  outside Node.
- **The lease token is now tested on its own.** The two stalled-sender tests only reach the
  case where the sender that took over has already finished, so removing just
  `AND lease_token = $3` from the "mark sent" or dead-letter update left all of them green;
  the status condition was doing the work. Two new tests hold the new sender inside its CRM
  call when the stalled sender's late call fails or succeeds. Without the token check the late
  failure dead-letters the step the other sender holds, and the late success marks it and posts
  the alert. That makes 19 Postgres tests. DESIGN.md's note on how the suite was checked is
  corrected to say this.

### Fixed
- **A stuck outbound call no longer hangs the event.** The README and the repo description listed
  outbound timeouts as handled, but nothing in the code set one: `withRetry` waited on each call for
  as long as it took, and the only test threw an error whose text was "timeout". A CRM or chat API
  that took the request and never answered held the event open until something else ended the
  connection. Each attempt now has a limit (`retry.attemptTimeoutMs`, default 10 s). When it runs
  out, the attempt counts as a failure and goes through the usual retry and dead-letter rules. The
  CRM and chat clients get a new last argument, `{ signal }`, an `AbortSignal` to pass to `fetch`.
  The cost: a chat API that accepts posts but answers after the limit now gets the alert once per
  attempt, since the chat post has no idempotency key (see Limits). 8 new tests, 2 of them on
  Postgres (21 Postgres tests in all), and one against a real HTTP server that never replies.
- **An unexpected failure in the handler is logged.** `src/server.ts` answered 500 for any
  error from `handleWebhook` and wrote nothing down, so the cause was invisible. It now
  logs the error with `console.error` before replying. The response body is unchanged
  (`internal error`, no details to the client).
- **Bad data is rejected at the door.** Zero, negative and out-of-range amounts, a
  negative timestamp and a non-letter currency were accepted and posted a "Payment
  received" alert. `created` was only checked to be a number, so `created: 1e15`
  passed, then `new Date(...)` threw inside the CRM step: the event was retried,
  dead-lettered with a 202, and every replay failed the same way. `created` must now be a positive Unix time a date can hold, `amount_cents` a
  positive safe integer, and `currency` three letters; anything else is a 400 at the
  door and the event id is not claimed.
- **Zero-decimal currencies in the alert.** `formatMoney` always divided by 100, so
  1000 JPY was announced as "10.00 JPY". Currencies with no minor unit (Stripe's
  zero-decimal list: JPY, KRW, VND and others) are now shown as whole units.
- **Customer text can't forge or ping in the alert.** A name typed at checkout went into
  the chat verbatim, so `<!channel> @everyone` plus a newline could ping the channel and
  add a fake "Payment received" line. Customer text is now one line (every line break,
  including U+2028/2029 and C1 controls, becomes a space), with `&<>` escaped and every mass
  mention broken, in the email too (a valid address like `x@everyone.com` would otherwise
  ping; the cost is a hidden character in such an address). A non-text or overlong name and an email that isn't shaped like
  one (`"@"`) are rejected at the door; they used to post `[object Object] <@>`.
- **The email is no longer wrapped in `<...>` in the alert.** The alert read
  `Name <email>`, and an email like `!channel|a@b.co` passes validation, so the message
  contained `<!channel|a@b.co>`, Slack's channel-mention token. It now reads
  `Name (email)`. Found by a pre-push AI review.
- **Three-decimal currencies in the alert.** 5120 KWD minor units was shown as
  "51.20 KWD" instead of 5.120. BHD, JOD, KWD, OMR and TND now use three decimals.

### Changed
- **CI cannot hang for hours on a stuck test.** The lease tests wait on promises that only
  resolve when the other sender reaches its call, so a regression there would wait forever and
  the job would run to GitHub's six-hour limit without a red test. `npm test` now gives each
  test 60 seconds, which reports the stuck test as failed, and the workflow job 15 minutes,
  which ends a run whose process still does not exit.
  The suite takes a few seconds.
- **`exactly-once-webhooks` bumped to `^0.11.2`** (from `^0.10.2`). The Postgres schema is
  unchanged and this repo uses none of the new functions. A lock timeout raised by the
  effect's own statements now keeps its original Postgres error.
- **`exactly-once-webhooks` bumped to `^0.10.2`.** Serialization errors under REPEATABLE READ /
  SERIALIZABLE no longer surface to racing callers. This repo uses the default isolation
  level, so its behaviour is unchanged; the full suite passes against a real Postgres.
- **`exactly-once-webhooks` is installed from npm** (`^0.10.1`) instead of the v0.10.0
  release tarball URL, now that it is on the registry. The README said it was not.
- **README names the signature header** (`payment-signature`) and says the timestamp
  tolerance is five minutes in either direction, which is what `src/signature.ts` checks.
- The README's first screen now says where a failed event goes (a dead-letter list
  that code can replay; there is no UI) and counts three gaps, not two: a restart
  is one, since handled events are remembered in memory. README Limits and
  DESIGN.md now also cover an old event replayed after a newer one (the CRM's last
  payment goes backwards), signed events that fail validation (400, not stored),
  and emails compared case-sensitively.

## [0.2.1] - 2026-11-20

Fixes from an AI review.

### Fixed
- **Signature check over the raw bytes.** The server decoded the body as UTF-8
  before computing the HMAC, so a validly signed body containing invalid UTF-8
  (e.g. a 0xff byte) was rejected with 401. The Buffer now goes to
  `verifySignature` unchanged and is decoded only for `JSON.parse`. A new HTTP
  test signs such a body independently of `sign()` and expects 200.
- The malformed-payload test now asserts that neither rejected event id
  (`evt_003`, `evt_004`) is claimed; it only checked the first.
- README: the backoff schedule in `server.ts` is 200/400/800 ms (4 attempts);
  the 2 s cap it mentioned is never reached there.
- `package.json` version brought in line with this changelog (it still said
  0.1.0 after the 0.2.0 entry).

### Added
- `Makefile` (`make check`, `make start`) and weekly Dependabot update PRs,
  landed after the 0.2.0 entry was written.

## [0.2.0] - 2026-11-19

### Added
- **Type checking.** A `tsconfig.json` under `strict`, a `typecheck` script, and
  TypeScript + `@types/node` as dev dependencies. The types were previously only
  stripped at runtime and never verified; CI now type-checks them.
- `DESIGN.md` — the pipeline diagram, the exactly-once-effects model, the crash
  window and why step order (idempotent first, non-idempotent last) is deliberate,
  the dead-letter/202 reasoning, and a failure model with an explicit
  "what this does NOT handle" section.
- `SECURITY.md` — a private disclosure channel.

### Changed
- CI runs on a **Node 22 and 24 matrix** (was Node 24 only) and now runs
  `npm run typecheck` before the tests.
- `engines.node` lowered to `>=22.18.0` (the first release with unflagged
  TypeScript type-stripping), matching the matrix.

## [0.1.0] - 2026-11-15

### Added
- Payment webhook → CRM upsert → chat alert, with signature verification
  (timestamp + HMAC, constant-time, rotation), an atomic idempotent claim, retries
  with exponential backoff, a dead-letter record with replay, and a 256 KB raw-body
  HTTP server. 18 tests, no runtime dependencies.
