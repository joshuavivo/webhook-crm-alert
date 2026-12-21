import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { CrmClient } from "../src/clients.ts";
import { withRetry } from "../src/retry.ts";
import { paymentEvent, setup, signed } from "./helpers.ts";

const retry = (attempts: number, attemptTimeoutMs: number) => ({ attempts, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, attemptTimeoutMs });
const never = () => new Promise<never>(() => {});

test("an attempt that never answers is timed out, and the next attempt gets a fresh signal", async () => {
  const signals: AbortSignal[] = [];
  const result = await withRetry((signal) => {
    signals.push(signal);
    return signals.length === 1 ? never() : Promise.resolve("ok");
  }, retry(3, 20));
  assert.equal(result, "ok");
  assert.equal(signals.length, 2);
  assert.equal(signals[0].reason.name, "AttemptTimeout");
  assert.equal(signals[1].aborted, false);
});

test("a call that ignores the signal and fails late is dropped, not an unhandled rejection", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  let failLate!: (err: Error) => void;
  const call = () => new Promise<never>((_, reject) => (failLate = reject));
  await assert.rejects(withRetry(call, retry(1, 20)), /gave up after 1 attempt\(s\): timed out after 20 ms/);
  failLate(new Error("late"));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, []);
});

test("a call that answers in time leaves no timer running", async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const before = timers();
  await withRetry(async () => "ok", retry(1, 60_000));
  assert.equal(timers(), before);
});

test("a CRM that takes the request and never replies: each request is cancelled, then the event is dead-lettered", async (t) => {
  // A real HTTP server that never answers, and a client that passes the signal to fetch.
  let requests = 0;
  let closed = 0;
  let onBothClosed!: () => void;
  const bothClosed = new Promise<void>((r) => (onBothClosed = r));
  const silent = createServer((_req, res) => {
    requests++;
    res.on("close", () => {
      if (++closed === 2) onBothClosed();
    });
  }).listen(0, "127.0.0.1");
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  await new Promise((r) => silent.once("listening", r));
  const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
  const crm: CrmClient = {
    async upsertContact(fields, { signal }) {
      const res = await fetch(url, { method: "POST", body: JSON.stringify(fields), signal });
      return (await res.json()) as { contactId: string };
    },
  };

  const { handler, chat, store } = setup(2, { crm, attemptTimeoutMs: 250 });
  const body = paymentEvent();
  const res = await handler.handleWebhook(body, signed(body));
  assert.equal(res.status, 202);
  await bothClosed;
  assert.equal(requests, 2);
  assert.equal(chat.calls, 0);
  const [dl] = store.deadLetters();
  assert.equal(dl.step, "crm_upsert");
  assert.equal(dl.attempts, 2);
  assert.equal(dl.error, "timed out after 250 ms");
});

test("a chat post that never answers is timed out and dead-lettered too", async () => {
  const { handler, crm, chat, store } = setup(2, { attemptTimeoutMs: 20 });
  chat.postMessage = never;
  const body = paymentEvent();
  assert.equal((await handler.handleWebhook(body, signed(body))).status, 202);
  assert.equal(crm.calls, 1);
  assert.equal(store.deadLetters()[0].step, "chat_alert");
  assert.equal(store.deadLetters()[0].error, "timed out after 20 ms");
});

test("attemptTimeoutMs must be something a timer can honour", () => {
  for (const attemptTimeoutMs of [0, -5, Number.NaN, 1.5, Infinity, 2 ** 31]) {
    assert.throws(() => setup(1, { attemptTimeoutMs }), /attemptTimeoutMs must be an integer/);
  }
});
