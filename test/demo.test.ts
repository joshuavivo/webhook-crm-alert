// The README shows this output, so a change to it has to be noticed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the demo prints what the README shows", () => {
  const demo = fileURLToPath(new URL("../examples/demo.ts", import.meta.url));
  const lines = execFileSync(process.execPath, [demo], { encoding: "utf8" }).trimEnd().split("\n");
  assert.deepEqual(lines, [
    "forged signature              401 refused             CRM writes: 0   alerts: 0",
    "real payment, chat is down    202 dead_lettered       CRM writes: 1   alerts: 0",
    "the provider sends it again   200 duplicate           CRM writes: 1   alerts: 0",
    "chat is back, replay it       done                    CRM writes: 1   alerts: 1",
    "",
    "in #payments: Payment received: 42.00 USD from Ada Example (ada@example.com) (event evt_1)",
  ]);
});
