import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SeenDeliveries, eveyMessage, sanitizeCategories, verifyEveySignature } from "../evey.js";

const secret = "s".repeat(64);
const sign = (timestamp, delivery, body, key = secret) =>
  `sha256=${crypto.createHmac("sha256", key).update(`${timestamp}.${delivery}.`).update(body).digest("hex")}`;

test("accepts a correct V2 signature", () => {
  const body = Buffer.from('{"event":"media.item.added"}');
  const now = Date.now();
  const timestamp = String(Math.floor(now / 1000));
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d1", signatureV2: sign(timestamp, "d1", body) }, body, now), true);
});

test("refuses wrong secret, tampered body, other delivery id, missing header", () => {
  const body = Buffer.from('{"a":1}');
  const now = Date.now();
  const timestamp = String(Math.floor(now / 1000));
  const good = sign(timestamp, "d1", body);
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d1", signatureV2: sign(timestamp, "d1", body, "x".repeat(64)) }, body, now), false);
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d1", signatureV2: good }, Buffer.from('{"a":2}'), now), false);
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d2", signatureV2: good }, body, now), false);
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d1" }, body, now), false);
  assert.equal(verifyEveySignature("", { timestamp, delivery: "d1", signatureV2: good }, body, now), false);
  assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d1", signatureV2: good }, undefined, now), false);
});

test("refuses a timestamp more than five minutes off, either way", () => {
  const body = Buffer.from("{}");
  const now = Date.now();
  for (const offset of [-301, 301]) {
    const timestamp = String(Math.floor(now / 1000) + offset);
    assert.equal(verifyEveySignature(secret, { timestamp, delivery: "d", signatureV2: sign(timestamp, "d", body) }, body, now), false);
  }
});

test("a delivery id is accepted once", () => {
  const seen = new SeenDeliveries();
  assert.equal(seen.firstTime("h", "d1"), true);
  assert.equal(seen.firstTime("h", "d1"), false);
  assert.equal(seen.firstTime("other", "d1"), true);
  assert.equal(seen.firstTime("h", "d1", Date.now() + 11 * 60_000), true);
});

test("messages follow the phone's categories", () => {
  const added = { event: "media.item.added", payload: { Title: "Speed Racer", MediaType: "movie", MediaItemID: "ba687f30-0470-4261-9149-0687392159a9" } };
  const hook = { label: "Home", categories: ["library"] };
  const message = eveyMessage(added, hook);
  assert.equal(message.body, "New movie: Speed Racer");
  assert.equal(message.itemId, "ba687f30-0470-4261-9149-0687392159a9");
  assert.equal(eveyMessage({ event: "playback.started", payload: { Title: "X", Username: "Sam" } }, hook), null);
  assert.equal(eveyMessage({ event: "playback.started", payload: { Title: "X", Username: "Sam" } }, { categories: ["playback"] }).body, "Sam started X.");
  assert.equal(eveyMessage({ event: "user.login.failed" }, { categories: ["library", "playback", "server"] }), null);
});

test("another user's request answer is dropped", () => {
  const answered = { event: "media.request.answered", payload: { Title: "Dune", RequestedBy: "usr-b" } };
  assert.equal(eveyMessage(answered, { userId: "usr-a", categories: ["requests"] }), null);
  assert.ok(eveyMessage(answered, { userId: "usr-b", categories: ["requests"] }));
});

test("untrusted text is cleaned and item ids are validated", () => {
  const evil = { event: "media.item.added", payload: { Title: "A\n\u0007B " + "x".repeat(500), MediaItemID: "../../etc?x=1" } };
  const message = eveyMessage(evil, { categories: ["library"] });
  assert.equal(message.itemId, "");
  assert.ok(!/[\u0000-\u001f]/.test(message.body));
  assert.ok(message.body.length <= 240);
  assert.deepEqual(sanitizeCategories(["library", "__proto__", "nope", "library"]), ["library"]);
});

test("server: register, manage key, signed delivery, replay, bad signature", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evey-relay-"));
  const port = 38000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    env: { ...process.env, PORT: String(port), ZELEFIN_PUSH_DATA_DIR: dir, PUBLIC_URL: `http://127.0.0.1:${port}`, APNS_KEY_ID: "", FCM_SERVICE_ACCOUNT: "" },
    stdio: "ignore",
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i += 1) {
      if (await fetch(`${base}/`).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    assert.equal((await post(`${base}/evey/v1/hooks`, JSON.stringify({ platform: "ios", token: "../../x" }))).status, 400);
    const registered = await post(`${base}/evey/v1/hooks`, JSON.stringify({ platform: "ios", token: "ab12".repeat(16), userId: "usr-a" }));
    assert.equal(registered.status, 201);
    const hook = await registered.json();
    assert.ok(hook.signingSecret && hook.manageKey && hook.url.endsWith(hook.hookId));
    const saved = fs.readFileSync(path.join(dir, "evey-hooks.json"), "utf8");
    assert.ok(!saved.includes(hook.manageKey), "manage key must be stored hashed");

    // Management needs the manage key, not just the address.
    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}`, { method: "DELETE" })).status, 204);
    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}`, { headers: { authorization: `Bearer ${hook.manageKey}` } })).status, 200);
    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}`, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${"a".repeat(43)}` }, body: "{}" })).status, 404);

    const body = JSON.stringify({ event: "media.item.added", payload: { Title: "Speed Racer", MediaType: "movie" } });
    const signed = (delivery, key = hook.signingSecret, ts = Math.floor(Date.now() / 1000)) => ({
      "X-Evey-Timestamp": String(ts),
      "X-Evey-Delivery": delivery,
      "X-Evey-Signature-V2": sign(String(ts), delivery, Buffer.from(body), key),
    });
    assert.equal((await post(hook.url, body)).status, 401, "unsigned");
    assert.equal((await post(hook.url, body, signed("d1", "z".repeat(64)))).status, 401, "wrong secret");
    assert.equal((await post(hook.url, body, signed("d2", hook.signingSecret, Math.floor(Date.now() / 1000) - 3600))).status, 401, "stale");
    // Valid: reaches the sender, which is not configured in the test, so 503 (a bad signature would be 401).
    assert.equal((await post(hook.url, body, signed("d3"))).status, 503);
    const replay = await post(hook.url, body, signed("d3"));
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    assert.equal((await post(`${base}/evey/v1/hook/${"A".repeat(43)}`, body, signed("d4"))).status, 404);

    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}/test`, { method: "POST" })).status, 404, "test needs the manage key");
    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}/test`, { method: "POST", headers: { authorization: `Bearer ${hook.manageKey}` } })).status, 503, "reaches the sender");

    // Deleting with the key forgets the phone.
    assert.equal((await fetch(`${base}/evey/v1/hooks/${hook.hookId}`, { method: "DELETE", headers: { authorization: `Bearer ${hook.manageKey}` } })).status, 204);
    assert.equal((await post(hook.url, body, signed("d5"))).status, 404);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
