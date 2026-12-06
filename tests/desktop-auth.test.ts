import assert from "node:assert/strict";
import { test } from "node:test";
import { openOAuthCallback } from "../src/desktop/auth/loopback.js";

test("rejects foreign OAuth state and closes after consuming one callback", async () => {
  const local = await openOAuthCallback("expected", new AbortController().signal);
  try {
    assert.equal((await fetch(new URL("?state=foreign&code=sample", local.uri))).status, 400);
    const accepted = await fetch(new URL("?state=expected&code=sample&client_id=oaiapp_demo", local.uri));
    assert.equal(accepted.status, 200);
    assert.deepEqual(await local.result, { code: "sample", clientId: "oaiapp_demo" });
    await assert.rejects(() => fetch(local.uri), TypeError);
  } finally {
    local.close();
  }
});

test("ends a denied OAuth attempt and rejects callbacks after an abort", async () => {
  const controller = new AbortController();
  const local = await openOAuthCallback("expected", controller.signal);
  assert.equal((await fetch(new URL("?state=expected&error=access_denied", local.uri))).status, 200);
  await assert.rejects(local.result, /отменён/i);
  const next = await openOAuthCallback("next", controller.signal);
  controller.abort();
  await assert.rejects(next.result, /отменён/i);
  await assert.rejects(() => fetch(next.uri), TypeError);
});
