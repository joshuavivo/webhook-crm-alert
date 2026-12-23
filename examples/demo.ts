// One payment, delivered twice, with the chat service down. No accounts or keys: the CRM and
// chat are the in-memory fakes from src/clients.ts. Run: npm run demo
import { FakeChat, FakeCrm } from "../src/clients.ts";
import { createHandler } from "../src/handler.ts";
import { realSleep } from "../src/retry.ts";
import { sign } from "../src/signature.ts";
import { MemoryStore } from "../src/store.ts";

const secret = "whsec_demo_only";
const crm = new FakeCrm();
const chat = new FakeChat();
const store = new MemoryStore();
const handler = createHandler({
  secret, crm, chat, store,
  retry: { attempts: 3, baseDelayMs: 100, maxDelayMs: 1000, sleep: realSleep },
  alertChannel: "#payments",
  now: () => new Date(),
});

const now = Math.floor(Date.now() / 1000);
const body = JSON.stringify({
  id: "evt_1",
  type: "payment.succeeded",
  created: now,
  data: { customer_email: "ada@example.com", customer_name: "Ada Example", amount_cents: 4200, currency: "usd" },
});
const signature = sign(body, secret, now);

const show = (label: string, result: string) =>
  console.log(`${label.padEnd(30)}${result.padEnd(24)}CRM writes: ${crm.calls}   alerts: ${chat.messages.length}`);

const forged = await handler.handleWebhook(body, sign(body, "not the secret", now));
show("forged signature", `${forged.status} refused`);

chat.failures = [new Error("503"), new Error("503"), new Error("503")];
const first = await handler.handleWebhook(body, signature);
show("real payment, chat is down", `${first.status} ${first.body.status}`);

const second = await handler.handleWebhook(body, signature);
show("the provider sends it again", `${second.status} ${second.body.duplicate ? "duplicate" : "processed"}`);

const replayed = await handler.replayDeadLetter("evt_1");
show("chat is back, replay it", replayed);

console.log(`\nin ${chat.messages[0]?.channel}: ${chat.messages[0]?.text}`);
