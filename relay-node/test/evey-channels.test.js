import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TitleBroker, planSignature, planSignatureOk, verifyTicket } from "../evey-channels.js";
import { eveyMessage, normalizeId } from "../evey.js";

// Same algorithm as the Evey plugin's lib/ticket.js.
function ticket(key, channelId, extra = {}, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ c: channelId, u: "usr-aaa", p: "prf-aaa", a: 0, e: Math.floor(now / 1000) + 600, n: crypto.randomBytes(12).toString("base64url"), ...extra })).toString("base64url");
  return `z1.${payload}.${crypto.createHmac("sha256", key).update(`z1.${payload}`).digest("base64url")}`;
}
const key = crypto.randomBytes(32).toString("hex");
const channel = "C".repeat(22);

test("tickets: valid, wrong key, wrong channel, expired, too long-lived, tampered", () => {
  assert.equal(verifyTicket(key, ticket(key, channel), channel)?.userId, "usr-aaa");
  assert.equal(verifyTicket(key, ticket(crypto.randomBytes(32).toString("hex"), channel), channel), null);
  assert.equal(verifyTicket(key, ticket(key, channel), "D".repeat(22)), null);
  assert.equal(verifyTicket(key, ticket(key, channel, {}, Date.now() - 3_600_000), channel), null);
  assert.equal(verifyTicket(key, ticket(key, channel, { e: Math.floor(Date.now() / 1000) + 86_400 }), channel), null);
  const [v, p, m] = ticket(key, channel).split(".");
  const forged = Buffer.from(JSON.stringify({ c: channel, u: "usr-aaa", a: 1, e: Math.floor(Date.now() / 1000) + 60, n: "n".repeat(12) })).toString("base64url");
  assert.equal(verifyTicket(key, `${v}.${forged}.${m}`, channel), null, "an edited payload keeps the old mac");
  assert.equal(verifyTicket(key, `${v}.${p}.${m.slice(1)}x`, channel), null);
  assert.equal(verifyTicket(key, "", channel), null);
});

test("channel fan-out rules: admin-only categories and request owners", () => {
  const phone = (o) => ({ label: "Evey", categories: ["library", "requests", "adminRequests", "playback"], userId: "usr-aaa", profileId: "prf-bbb", strictOwner: true, requiresAdmin: true, isAdmin: false, ...o });
  const play = { event: "playback.started", payload: { title: "Speed Racer", username: "kim" } };
  assert.equal(eveyMessage(play, phone({})), null, "a non-admin never hears playback, even if its categories say so");
  assert.ok(eveyMessage(play, phone({ isAdmin: true })));
  const answer = (owner) => ({ event: "media.request.available", payload: { title: "Dune", requested_by: owner } });
  assert.ok(eveyMessage(answer("usr-aaa"), phone({})));
  assert.ok(eveyMessage(answer("PRF-BBB"), phone({})), "profile id also matches");
  assert.equal(eveyMessage(answer("usr-zzz"), phone({})), null);
  assert.equal(eveyMessage(answer("0196e9aa-10b2-7e0f-8e0b-51c1c1a6f3d2"), phone({})), null, "ids that cannot be matched are dropped, not broadcast");
  assert.equal(eveyMessage(answer(""), phone({})), null);
  assert.equal(normalizeId("usr-0196-E9AA"), "0196e9aa");
});

test("server: create channel, join with tickets, admin gating, replay, delivery", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evey-chan-"));
  const port = 39000 + Math.floor(Math.random() * 1000);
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
    const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const created = await (await post(`${base}/evey/v2/channels`, "{}")).json();
    assert.ok(created.channelId && created.ticketKey && created.hookSecret && created.url.endsWith(`/hook/${created.channelId}`));
    const ch = `${base}/evey/v2/channels/${created.channelId}`;
    const join = (extra, token = "ab12".repeat(16), ticketExtra = {}) => post(`${ch}/devices`, { platform: "ios", token, ticket: ticket(created.ticketKey, created.channelId, ticketExtra), categories: ["library", "playback", "server"], ...extra });

    const member = await join({}, "ab12".repeat(16), { u: "usr-member" });
    assert.equal(member.status, 201);
    const memberBody = await member.json();
    assert.deepEqual(memberBody.categories, ["library"], "a member cannot subscribe to admin-only categories");
    const admin = await (await join({}, "cd34".repeat(16), { u: "usr-admin", a: 1 })).json();
    assert.deepEqual(admin.categories, ["library", "playback", "server"]);
    const saved = fs.readFileSync(path.join(dir, "evey-channels.json"), "utf8");
    assert.ok(!saved.includes(memberBody.manageKey) && !saved.includes(admin.manageKey), "manage keys are stored hashed");

    const used = ticket(created.ticketKey, created.channelId);
    assert.equal((await post(`${ch}/devices`, { platform: "ios", token: "ee55".repeat(16), ticket: used })).status, 201);
    assert.equal((await post(`${ch}/devices`, { platform: "ios", token: "ee55".repeat(16), ticket: used })).status, 403, "a ticket is spent once");
    assert.equal((await post(`${ch}/devices`, { platform: "ios", token: "ee55".repeat(16), ticket: ticket("00".repeat(32), created.channelId) })).status, 403, "wrong key");
    assert.equal((await post(`${ch}/devices`, { platform: "ios", token: "../x", ticket: ticket(created.ticketKey, created.channelId) })).status, 400);
    assert.equal((await post(`${base}/evey/v2/channels/${"Z".repeat(22)}/devices`, { platform: "ios", token: "ee55".repeat(16), ticket: used })).status, 404);

    // Only an administrator's ticket opens the webhook details.
    assert.equal((await post(`${ch}/info`, { ticket: ticket(created.ticketKey, created.channelId) })).status, 403);
    const info = await (await post(`${ch}/info`, { ticket: ticket(created.ticketKey, created.channelId, { a: 1 }) })).json();
    assert.equal(info.hookSecret, created.hookSecret);
    assert.equal(info.verified, false);

    // Names: only an administrator's ticket may name other profiles.
    const names = (extra) => post(`${ch}/profiles`, { names: { "prf-bbb111": "Kim" }, ...extra });
    assert.equal((await names({ ticket: ticket(created.ticketKey, created.channelId) })).status, 403);
    assert.equal((await names({ ticket: ticket(created.ticketKey, created.channelId, { a: 1 }) })).status, 204);
    assert.ok(fs.readFileSync(path.join(dir, "evey-channels.json"), "utf8").includes('"bbb111":"Kim"'));

    // A phone changes only its own registration, with its own key.
    const own = `${ch}/devices/${memberBody.deviceId}`;
    assert.equal((await fetch(own)).status, 401);
    assert.equal((await fetch(own, { headers: { authorization: `Bearer ${admin.manageKey}` } })).status, 401, "another phone's key does not work");
    const put = await fetch(own, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${memberBody.manageKey}` }, body: JSON.stringify({ categories: ["library", "server", "requests"] }) });
    assert.deepEqual((await put.json()).categories, ["library", "requests"]);

    // The Evey webhook: signed with the channel secret.
    const body = JSON.stringify({ event: "media.item.added", payload: { Title: "Speed Racer", MediaType: "movie" } });
    const signed = (delivery, secret = created.hookSecret) => {
      const ts = String(Math.floor(Date.now() / 1000));
      return { "X-Evey-Timestamp": ts, "X-Evey-Delivery": delivery, "X-Evey-Signature-V2": `sha256=${crypto.createHmac("sha256", secret).update(`${ts}.${delivery}.`).update(body).digest("hex")}` };
    };
    assert.equal((await post(created.url, body)).status, 401);
    assert.equal((await post(created.url, body, signed("x1", "z".repeat(64)))).status, 401);
    const delivered = await post(created.url, body, signed("x2"));
    assert.equal(delivered.status, 200, "valid; the test relay has no APNs so nothing is actually sent");
    assert.equal((await post(created.url, body, signed("x2"))).status, 200);
    assert.equal((await (await post(`${ch}/info`, { ticket: ticket(created.ticketKey, created.channelId, { a: 1 }) })).json()).verified, true);

    // Leaving forgets the phone.
    assert.equal((await fetch(own, { method: "DELETE", headers: { authorization: `Bearer ${memberBody.manageKey}` } })).status, 204);
    assert.equal((await fetch(own, { headers: { authorization: `Bearer ${memberBody.manageKey}` } })).status, 401);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("plugin requests: signatures, long poll, and a title that arrives while an alert waits", async () => {
  const k = "k".repeat(64);
  const ts = String(Math.floor(Date.now() / 1000));
  assert.ok(planSignatureOk(k, planSignature(k, "wanted", "chan", ts), ts, Date.now(), "wanted", "chan"));
  assert.ok(!planSignatureOk(k, planSignature(k, "wanted", "chan", ts), ts, Date.now(), "wanted", "other"), "bound to the channel");
  assert.ok(!planSignatureOk(k, planSignature(k, "title", "chan", "i", "Dune", "movie", ts), ts, Date.now(), "title", "chan", "i", "Other", "movie"), "bound to the title");
  assert.ok(!planSignatureOk(k, planSignature(k, "wanted", "chan", ts), ts, Date.now() + 3_600_000, "wanted", "chan"), "stale");
  assert.ok(!planSignatureOk(k, "zz", ts, Date.now(), "wanted", "chan"));

  const broker = new TitleBroker();
  assert.equal(broker.pluginAlive("chan"), false);
  const idle = broker.poll("chan", 30); // nothing wanted: returns empty after the hold
  assert.deepEqual(await idle, []);
  assert.equal(broker.pluginAlive("chan"), true);
  const poll = broker.poll("chan", 2000);
  const waiting = broker.want("chan", "item1", 2000);
  assert.deepEqual(await poll, ["item1"], "a wanted id wakes the poll at once");
  broker.store("chan", "item1", "Dune", "movie");
  await waiting;
  assert.equal(broker.cached("chan", "item1").title, "Dune");
  const started = Date.now();
  await broker.want("chan", "never", 60);
  assert.ok(Date.now() - started >= 50, "gives up and sends without a title");
});
