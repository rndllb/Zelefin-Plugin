import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";
import express from "express";
import { embyMessage } from "./emby.js";
import { ADMIN_ONLY_CATEGORIES, DEVICE_TTL_MS, EveyChannelStore, TitleBroker, planSignatureOk, verifyTicket } from "./evey-channels.js";
import { normalizeId } from "./evey.js";
import { EVEY_DEFAULT_CATEGORIES, EveyHookStore, SeenDeliveries, eveyEventName, eveyEventShape, eveyMessage, sanitizeCategories, verifyEveySignature } from "./evey.js";
import { HookStore } from "./hooks.js";
import { siloMessage, verifySiloSignature } from "./silo.js";

const PORT = Number(process.env.PORT) || 3000;
const BUNDLE_ID = (process.env.APNS_BUNDLE_ID || "app.zelefin.client").trim();

function credentials() {
  const keyId = (process.env.APNS_KEY_ID || "").trim();
  const teamId = (process.env.APNS_TEAM_ID || "").trim();
  const pem = (process.env.APNS_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (!keyId || !teamId || !pem.includes("BEGIN")) {
    return null;
  }
  return {
    keyId,
    teamId,
    bundleId: BUNDLE_ID,
    pem,
    preferProduction: String(process.env.APNS_PRODUCTION || "").toLowerCase() === "true",
  };
}

function b64url(data) {
  return Buffer.from(data)
    .toString("base64")
    .replace(/=+$/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function jwtFor(creds) {
  const header = b64url(JSON.stringify({ alg: "ES256", kid: creds.keyId }));
  const iat = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ iss: creds.teamId, iat }));
  const unsigned = `${header}.${payload}`;
  const key = crypto.createPrivateKey(creds.pem);
  const signature = crypto.sign("sha256", Buffer.from(unsigned), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${unsigned}.${b64url(signature)}`;
}

function payloadFor(message) {
  const alert = { title: message.title, body: message.body };
  if (message.subtitle) {
    alert.subtitle = message.subtitle;
  }
  return JSON.stringify({
    aps: { sound: "default", alert },
    itemId: message.itemId || null,
    seriesId: message.seriesId || null,
    siloItemId: message.siloItemId || null,
    type: message.type || null,
  });
}

function hosts(preferProduction) {
  return preferProduction ? [true, false] : [false, true];
}

function isBadDeviceToken(status, body) {
  return status === 400 && String(body).includes("BadDeviceToken");
}

function tokenIsDead(status, body) {
  return status === 410 || String(body).includes("Unregistered");
}

function sendOne(host, creds, token, body, authorization) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${host}`);
    client.on("error", reject);
    const pathToken = String(token).trim().replace(/ /g, "");
    const request = client.request({
      ":method": "POST",
      ":path": `/3/device/${pathToken}`,
      authorization: `bearer ${authorization}`,
      "apns-topic": creds.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let data = "";
    request.setEncoding("utf8");
    request.on("response", (headers) => {
      request.on("data", (chunk) => {
        data += chunk;
      });
      request.on("end", () => {
        client.close();
        const status = Number(headers[":status"] || 0);
        resolve({ status, body: data, ok: status >= 200 && status < 300 });
      });
    });
    request.on("error", (error) => {
      client.close();
      reject(error);
    });
    request.end(body);
  });
}

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const FCM_CHANNEL_ID = (process.env.FCM_CHANNEL_ID || "zelefin_alerts").trim();

const BUNDLED_FCM_ACCOUNT = new URL("./fcm-service-account.json", import.meta.url);

function fcmAccount() {
  let raw = (process.env.FCM_SERVICE_ACCOUNT || "").trim();
  const file = (process.env.FCM_SERVICE_ACCOUNT_FILE || "").trim() || (fs.existsSync(BUNDLED_FCM_ACCOUNT) ? BUNDLED_FCM_ACCOUNT : "");
  if (!raw && file) {
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
  }
  if (!raw) {
    return null;
  }
  try {
    const json = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    const privateKey = String(json.private_key || "").replace(/\\n/g, "\n");
    if (!json.client_email || !json.project_id || !privateKey.includes("BEGIN")) {
      return null;
    }
    return {
      clientEmail: json.client_email,
      projectId: (process.env.FCM_PROJECT_ID || json.project_id).trim(),
      privateKey,
      tokenUri: json.token_uri || "https://oauth2.googleapis.com/token",
    };
  } catch {
    return null;
  }
}

let fcmAccessToken = { value: "", expiresAt: 0, clientEmail: "" };

async function fcmAuthorization(account) {
  const now = Math.floor(Date.now() / 1000);
  if (fcmAccessToken.value && fcmAccessToken.clientEmail === account.clientEmail && fcmAccessToken.expiresAt - 120 > now) {
    return fcmAccessToken.value;
  }
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: account.clientEmail,
    scope: FCM_SCOPE,
    aud: account.tokenUri,
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claims}`;
  const signature = crypto.sign("sha256", Buffer.from(unsigned), crypto.createPrivateKey(account.privateKey));
  const response = await fetch(account.tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${b64url(signature)}`,
    }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.access_token) {
    throw new Error(`Google OAuth returned ${response.status}`);
  }
  fcmAccessToken = {
    value: json.access_token,
    expiresAt: now + Number(json.expires_in || 3600),
    clientEmail: account.clientEmail,
  };
  return fcmAccessToken.value;
}

// Notification + data message: Android draws it while Zelefin is closed, and a tap
// hands the data keys to the launcher activity as intent extras.
function fcmMessageFor(token, message) {
  const data = { title: message.title, body: message.body };
  for (const key of ["subtitle", "itemId", "seriesId", "siloItemId", "type"]) {
    if (message[key]) {
      data[key] = message[key];
    }
  }
  const notification = { channel_id: FCM_CHANNEL_ID, sound: "default" };
  if (message.itemId) {
    notification.tag = message.itemId;
  }
  return {
    message: {
      token,
      notification: {
        title: message.title,
        body: message.subtitle ? `${message.subtitle} · ${message.body}` : message.body,
      },
      data,
      android: { priority: "HIGH", notification },
    },
  };
}

function fcmTokenIsDead(status, body) {
  const text = JSON.stringify(body || {});
  if (status === 404 || text.includes("UNREGISTERED")) {
    return true;
  }
  return status === 400 && text.includes("INVALID_ARGUMENT") && /registration token/i.test(text);
}

async function sendFcmToken(account, token, message, authorization) {
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${authorization}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(fcmMessageFor(token, message)),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, expired: !response.ok && fcmTokenIsDead(response.status, body) };
}

async function sendToken(creds, token, message, authorization) {
  const json = payloadFor(message);
  let last = { status: 0, body: "", ok: false };
  for (const production of hosts(creds.preferProduction)) {
    const host = production ? "api.push.apple.com" : "api.sandbox.push.apple.com";
    last = await sendOne(host, creds, token, json, authorization);
    if (last.ok) {
      return { ...last, expired: false };
    }
    if (last.status >= 500 || !isBadDeviceToken(last.status, last.body)) {
      break;
    }
  }
  return { ...last, expired: tokenIsDead(last.status, last.body) || isBadDeviceToken(last.status, last.body) };
}

const app = express();
app.disable("x-powered-by");
// Production sits behind one reverse proxy (Hostinger), so read the caller's address from the hop it adds; set
// TRUST_PROXY=0 when running without one. Per-address limits then see the caller, not the proxy.
{
  const setting = process.env.TRUST_PROXY ?? "1";
  const hops = Number(setting);
  app.set("trust proxy", Number.isInteger(hops) ? hops : setting);
}
// Keep the raw bytes too: Silo signs the exact body it sends.
app.use(express.json({ limit: "256kb", verify: (req, _res, buf) => { req.rawBody = buf; } }));

app.get("/healthz", (_req, res) => {
  const apns = Boolean(credentials());
  const fcm = Boolean(fcmAccount());
  if (!apns && !fcm) {
    res.status(503).json({ ok: false, apns, fcm, error: "APNs and Firebase are not configured" });
    return;
  }
  res.json({ ok: true, apns, fcm });
});

app.get("/", (_req, res) => {
  res.type("text/plain").send("Zelefin push");
});

function tokenList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map((token) => String(token).trim()).filter(Boolean))].slice(0, 200);
}

app.post("/v1/send", async (req, res) => {
  const tokens = tokenList(req.body?.tokens);
  const fcmTokens = tokenList(req.body?.fcmTokens);
  const body = String(req.body?.body || "").trim();
  if ((tokens.length === 0 && fcmTokens.length === 0) || !body) {
    res.status(400).json({ error: "tokens or fcmTokens, and body, are required" });
    return;
  }
  const creds = tokens.length > 0 ? credentials() : null;
  const account = fcmTokens.length > 0 ? fcmAccount() : null;
  if (!creds && !account) {
    res.status(503).json({ error: tokens.length > 0 ? "APNs is not configured" : "Firebase is not configured" });
    return;
  }
  const message = {
    title: String(req.body.title || "Zelefin").trim() || "Zelefin",
    subtitle: req.body.subtitle ? String(req.body.subtitle).trim() : "",
    body,
    itemId: req.body.itemId ? String(req.body.itemId).trim() : "",
    seriesId: req.body.seriesId ? String(req.body.seriesId).trim() : "",
    type: req.body.type ? String(req.body.type).trim() : "",
  };
  res.json({ expiredTokens: await deliver(message, tokens, fcmTokens, creds, account) });
});

/** Sends one message to every token, and returns the tokens Apple or Google reported as no longer valid. */
async function deliver(message, tokens, fcmTokens, creds, account) {
  return (await deliverDetailed(message, tokens, fcmTokens, creds, account)).expiredTokens;
}

/** Like [deliver], and also counts what Apple or Google accepted, for callers that tell the user. */
async function deliverDetailed(message, tokens, fcmTokens, creds, account) {
  const expiredTokens = [];
  let delivered = 0;
  if (creds) {
    const authorization = jwtFor(creds);
    for (const token of tokens) {
      try {
        const result = await sendToken(creds, token, message, authorization);
        if (result.ok) {
          delivered += 1;
        }
        if (result.expired) {
          expiredTokens.push(token);
        }
      } catch {
        // Keep going; one bad token must not drop the rest.
      }
    }
  }
  if (account) {
    let authorization = "";
    try {
      authorization = await fcmAuthorization(account);
    } catch (error) {
      console.warn(`fcm auth failed: ${error.message}`);
    }
    if (authorization) {
      for (const token of fcmTokens) {
        try {
          const result = await sendFcmToken(account, token, message, authorization);
          if (result.ok) {
            delivered += 1;
          }
          if (result.expired) {
            expiredTokens.push(token);
          }
        } catch {
          // Keep going; one bad token must not drop the rest.
        }
      }
    }
  }
  return { expiredTokens, delivered };
}

// Emby and Silo cannot run the Zelefin plugin, so each phone registers here and gets a private
// webhook address that the app adds to the user's notifications on that server.
const DATA_DIR = (process.env.ZELEFIN_PUSH_DATA_DIR || "").trim() || path.join(os.homedir(), ".zelefin-push");
const PUBLIC_URL = (process.env.PUBLIC_URL || "https://push.zelefin.app").trim().replace(/\/+$/, "");

function hookRegistration(body) {
  const platform = String(body?.platform || "").trim().toLowerCase();
  const token = String(body?.token || "").trim();
  if ((platform !== "ios" && platform !== "android") || !token || token.length > 4096) {
    return null;
  }
  const registration = { platform, token };
  if (body?.label !== undefined) {
    registration.label = String(body.label).trim().slice(0, 60);
  }
  if (body?.signingSecret !== undefined) {
    registration.signingSecret = String(body.signingSecret).trim().slice(0, 512);
  }
  return registration;
}

/** Register, update, and forget routes for one server type, under `/<name>/v1/hooks`. */
function hookRoutes(name, store) {
  app.post(`/${name}/v1/hooks`, (req, res) => {
    const registration = hookRegistration(req.body);
    if (!registration) {
      res.status(400).json({ error: "platform (ios or android) and token are required" });
      return;
    }
    const hookId = store.create(registration);
    if (!hookId) {
      res.status(503).json({ error: "The push service could not save this phone" });
      return;
    }
    res.status(201).json({ hookId, url: `${PUBLIC_URL}/${name}/v1/hook/${hookId}` });
  });

  app.put(`/${name}/v1/hooks/:hookId`, (req, res) => {
    const registration = hookRegistration(req.body);
    if (!registration) {
      res.status(400).json({ error: "platform (ios or android) and token are required" });
      return;
    }
    if (!store.update(req.params.hookId, registration)) {
      res.status(404).json({ error: "Unknown hook" });
      return;
    }
    res.json({ ok: true });
  });

  app.delete(`/${name}/v1/hooks/:hookId`, (req, res) => {
    store.remove(req.params.hookId);
    res.status(204).end();
  });
}

/** Sends one hook's alert, and forgets the hook when Apple or Google says the phone is gone. */
async function sendHook(store, hookId, hook, message, res) {
  if (!message || !store.allow(hookId)) {
    res.status(202).json({ sent: false });
    return;
  }
  const ios = hook.platform === "ios";
  const creds = ios ? credentials() : null;
  const account = ios ? null : fcmAccount();
  if (!creds && !account) {
    console.warn(`${message.type || "hook"}: ${ios ? "APNs" : "Firebase"} is not configured`);
    res.status(503).json({ error: ios ? "APNs is not configured" : "Firebase is not configured" });
    return;
  }
  const expired = await deliver(message, ios ? [hook.token] : [], ios ? [] : [hook.token], creds, account);
  if (expired.length > 0) {
    store.remove(hookId);
  }
  res.json({ sent: expired.length === 0 });
}

const embyHooks = new HookStore(path.join(DATA_DIR, "emby-hooks.json"));
const siloHooks = new HookStore(path.join(DATA_DIR, "silo-hooks.json"));
hookRoutes("emby", embyHooks);
hookRoutes("silo", siloHooks);

// Emby posts JSON, or multipart with the JSON in a "data" field when that request type is picked.
app.post("/emby/v1/hook/:hookId", express.text({ type: ["multipart/*", "text/*"], limit: "512kb" }), async (req, res) => {
  const hook = embyHooks.get(req.params.hookId);
  if (!hook) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  const event = embyEvent(req);
  await sendHook(embyHooks, req.params.hookId, hook, event && embyMessage(event), res);
});

// Silo signs every delivery; until the app hands over the signing secret, the hook sends nothing.
app.post("/silo/v1/hook/:hookId", async (req, res) => {
  const hook = siloHooks.get(req.params.hookId);
  if (!hook) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  if (!verifySiloSignature(hook.signingSecret, req.get("X-Silo-Signature"), req.rawBody)) {
    res.status(401).json({ error: "Signature did not match" });
    return;
  }
  await sendHook(siloHooks, req.params.hookId, hook, siloMessage(req.body, hook.label), res);
});

// Evey: one webhook per phone, signed. See evey.js for how the two secrets divide the work.
const eveyHooks = new EveyHookStore(path.join(DATA_DIR, "evey-hooks.json"));
const eveyDeliveries = new SeenDeliveries();
const registrationLimit = new Map();

/** At most [limit] hits an hour per caller address, kept in memory. */
function limited(bucket, key, limit) {
  const now = Date.now();
  const hits = (bucket.get(key) || []).filter((time) => now - time < 3_600_000);
  if (hits.length >= limit) {
    bucket.set(key, hits);
    return true;
  }
  hits.push(now);
  bucket.set(key, hits);
  if (bucket.size > 50_000) {
    bucket.clear();
  }
  return false;
}

function bearer(req) {
  const match = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(String(req.get("authorization") || ""));
  return match ? match[1] : "";
}

app.post("/evey/v1/hooks", (req, res) => {
  if (limited(registrationLimit, req.ip, 60)) {
    res.status(429).json({ error: "Too many registrations from this address. Try again later." });
    return;
  }
  const registration = hookRegistration(req.body);
  if (!registration) {
    res.status(400).json({ error: "platform (ios or android) and token are required" });
    return;
  }
  // An Apple token is hex and goes into a URL path on Apple's host, so nothing else is let through.
  if (registration.platform === "ios" && !/^[0-9a-fA-F]{32,200}$/.test(registration.token.replace(/ /g, ""))) {
    res.status(400).json({ error: "token is not valid" });
    return;
  }
  const categories = req.body?.categories === undefined ? EVEY_DEFAULT_CATEGORIES : sanitizeCategories(req.body.categories);
  const userId = String(req.body?.userId || "").trim().slice(0, 80);
  const created = eveyHooks.createEvey({ platform: registration.platform, token: registration.token, label: registration.label, userId, categories });
  if (!created) {
    res.status(503).json({ error: "The push service could not save this phone" });
    return;
  }
  res.status(201).json({
    hookId: created.id,
    url: `${PUBLIC_URL}/evey/v1/hook/${created.id}`,
    signingSecret: created.signingSecret,
    manageKey: created.manageKey,
    categories,
  });
});

app.get("/evey/v1/hooks/:hookId", (req, res) => {
  if (!eveyHooks.authorize(req.params.hookId, bearer(req))) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  const hook = eveyHooks.get(req.params.hookId);
  res.json({ verified: Boolean(hook.verified), categories: hook.categories });
});

app.put("/evey/v1/hooks/:hookId", (req, res) => {
  if (!eveyHooks.authorize(req.params.hookId, bearer(req))) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  const change = {};
  if (req.body?.token !== undefined) {
    const token = String(req.body.token).trim();
    if (!token || token.length > 4096) {
      res.status(400).json({ error: "token is not valid" });
      return;
    }
    change.token = token;
  }
  if (req.body?.categories !== undefined) {
    change.categories = sanitizeCategories(req.body.categories);
  }
  if (req.body?.label !== undefined) {
    change.label = String(req.body.label).trim().slice(0, 60);
  }
  eveyHooks.updateEvey(req.params.hookId, change);
  res.json({ ok: true });
});

const testLimit = new Map();

// Sends a test alert to this phone, so push can be checked before Evey's webhook is set up.
app.post("/evey/v1/hooks/:hookId/test", async (req, res) => {
  if (!eveyHooks.authorize(req.params.hookId, bearer(req))) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  if (limited(testLimit, req.params.hookId, 10)) {
    res.status(429).json({ error: "Too many test alerts. Try again later." });
    return;
  }
  const hook = eveyHooks.get(req.params.hookId);
  const message = { title: hook.label || "Evey", subtitle: "", body: "Zelefin push alerts are working on this device.", itemId: "", seriesId: "", type: "test" };
  const ios = hook.platform === "ios";
  const creds = ios ? credentials() : null;
  const account = ios ? null : fcmAccount();
  if (!creds && !account) {
    res.status(503).json({ error: ios ? "APNs is not configured" : "Firebase is not configured" });
    return;
  }
  // Unlike the other routes, say whether Apple or Google took the alert, so the app can tell the truth.
  const result = await deliverDetailed(message, ios ? [hook.token] : [], ios ? [] : [hook.token], creds, account);
  if (result.expiredTokens.length > 0) {
    res.status(410).json({ error: "This device's push token is no longer valid. Turn Push Alerts off and on." });
  } else if (result.delivered === 0) {
    console.log(`evey: test alert for ${req.params.hookId.slice(0, 6)} was not accepted by ${ios ? "Apple" : "Google"}`);
    res.status(502).json({ error: "The push provider did not accept the alert" });
  } else {
    res.json({ sent: true });
  }
});

app.delete("/evey/v1/hooks/:hookId", (req, res) => {
  if (eveyHooks.authorize(req.params.hookId, bearer(req))) {
    eveyHooks.remove(req.params.hookId);
  }
  res.status(204).end();
});

app.post("/evey/v1/hook/:hookId", async (req, res) => {
  const hook = eveyHooks.get(req.params.hookId);
  if (!hook) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  const signed = verifyEveySignature(
    hook.signingSecret,
    { timestamp: req.get("X-Evey-Timestamp"), delivery: req.get("X-Evey-Delivery"), signatureV2: req.get("X-Evey-Signature-V2") },
    req.rawBody,
  );
  if (!signed) {
    // Which header was missing helps an admin fix the webhook; no secret or body is ever logged.
    const missing = ["X-Evey-Timestamp", "X-Evey-Delivery", "X-Evey-Signature-V2"].filter((name) => !req.get(name));
    console.log(`evey: refused a delivery for ${req.params.hookId.slice(0, 6)} (${missing.length ? `missing ${missing.join(", ")}` : "signature or clock did not match"}; body ${req.rawBody ? req.rawBody.length : 0} bytes)`);
    res.status(401).json({ error: "Signature did not match" });
    return;
  }
  // Evey retries a failed delivery under the same id; answer a repeat with success and send nothing.
  if (!eveyDeliveries.firstTime(req.params.hookId, req.get("X-Evey-Delivery"))) {
    res.status(200).json({ sent: false, duplicate: true });
    return;
  }
  eveyHooks.markVerified(req.params.hookId);
  console.log(`evey: signed delivery for ${req.params.hookId.slice(0, 6)}`);
  const event = req.body && typeof req.body === "object" ? req.body : {};
  const name = eveyEventName(event);
  if (/(^|[._-])(ping|test)([._-]|$)/.test(name)) {
    const message = { title: hook.label || "Evey", subtitle: "", body: "Zelefin notifications are on for this server.", itemId: "", seriesId: "", type: "test" };
    await sendHook(eveyHooks, req.params.hookId, hook, message, res);
    return;
  }
  const message = eveyMessage(event, hook);
  if (!message) {
    console.log(`evey: ignored ${name || "unknown event"} ${eveyEventShape(event)}`);
  }
  await sendHook(eveyHooks, req.params.hookId, hook, message, res);
});

// Evey server channels: ONE webhook per Evey server, shared by every user's phone. The Zelefin plugin inside the
// Evey server vouches for each phone with a signed ticket (see evey-channels.js), so no login token ever reaches
// this relay and the relay never has to call the (often private) Evey server.
const eveyChannels = new EveyChannelStore(path.join(DATA_DIR, "evey-channels.json"));
const channelCreateLimit = new Map();
const channelJoinLimit = new Map();
const channelEventLimit = new Map();

function channelUrl(channelId) {
  return `${PUBLIC_URL}/evey/v2/hook/${channelId}`;
}

/** Checks a ticket from the request body against its channel, and spends its nonce. Null when anything is off. */
function joinTicket(req, channel) {
  const proof = verifyTicket(channel.ticketKey, req.body?.ticket, req.params.channelId);
  if (!proof || !eveyChannels.useNonce(req.params.channelId, proof.nonce)) {
    return null;
  }
  return proof;
}

app.post("/evey/v2/channels", (req, res) => {
  if (limited(channelCreateLimit, req.ip, 10)) {
    res.status(429).json({ error: "Too many requests from this address. Try again later." });
    return;
  }
  const created = eveyChannels.create();
  if (!created) {
    res.status(503).json({ error: "The push service could not create a channel" });
    return;
  }
  // The keys are shown once, to the administrator's app: the ticket key goes into the plugin, the secret into Evey's webhook.
  res.status(201).json({
    channelId: created.id,
    ticketKey: created.channel.ticketKey,
    hookSecret: created.channel.hookSecret,
    url: channelUrl(created.id),
  });
});

app.post("/evey/v2/channels/:channelId/info", (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  const proof = channel && joinTicket(req, channel);
  if (!proof || !proof.isAdmin) {
    res.status(403).json({ error: "Only an administrator of this Evey server can read this" });
    return;
  }
  res.json({ verified: channel.verified, url: channelUrl(req.params.channelId), hookSecret: channel.hookSecret, devices: Object.keys(channel.devices).length });
});

/** An administrator's app tells the relay every profile's name (Evey lists them for admins), so alerts can say who. */
app.post("/evey/v2/channels/:channelId/profiles", (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  const proof = channel && joinTicket(req, channel);
  if (!proof || !proof.isAdmin) {
    res.status(403).json({ error: "Only an administrator of this Evey server can do this" });
    return;
  }
  const names = req.body?.names && typeof req.body.names === "object" && !Array.isArray(req.body.names) ? Object.entries(req.body.names).slice(0, 500) : [];
  for (const [profileId, name] of names) {
    if (typeof name === "string" && /^[A-Za-z0-9_-]{3,80}$/.test(profileId)) {
      eveyChannels.setProfileName(req.params.channelId, profileId, name);
    }
  }
  res.status(204).end();
});

app.post("/evey/v2/channels/:channelId/devices", (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  if (!channel || limited(channelJoinLimit, `${req.params.channelId}`, 600)) {
    res.status(channel ? 429 : 404).json({ error: channel ? "Too many phones joined recently. Try again later." : "Unknown channel" });
    return;
  }
  const registration = hookRegistration(req.body);
  if (!registration || (registration.platform === "ios" && !/^[0-9a-fA-F]{32,200}$/.test(registration.token.replace(/ /g, "")))) {
    res.status(400).json({ error: "platform (ios or android) and a valid token are required" });
    return;
  }
  const proof = joinTicket(req, channel);
  if (!proof) {
    res.status(403).json({ error: "The Evey server did not vouch for this phone" });
    return;
  }
  const wanted = req.body?.categories === undefined ? EVEY_DEFAULT_CATEGORIES : sanitizeCategories(req.body.categories);
  const categories = proof.isAdmin ? wanted : wanted.filter((name) => !ADMIN_ONLY_CATEGORIES.has(name));
  const joined = eveyChannels.addDevice(req.params.channelId, { platform: registration.platform, token: registration.token, userId: proof.userId, profileId: proof.profileId, isAdmin: proof.isAdmin, categories });
  if (!joined) {
    res.status(503).json({ error: "The push service could not save this phone" });
    return;
  }
  eveyChannels.setProfileName(req.params.channelId, proof.profileId, req.body?.name);
  res.status(201).json({ deviceId: joined.deviceId, manageKey: joined.manageKey, admin: proof.isAdmin, categories, verified: channel.verified });
});

function authorizedDevice(req, res) {
  if (!eveyChannels.authorize(req.params.channelId, req.params.deviceId, bearer(req))) {
    res.status(401).json({ error: "Unknown phone" });
    return null;
  }
  return eveyChannels.device(req.params.channelId, req.params.deviceId);
}

app.get("/evey/v2/channels/:channelId/devices/:deviceId", (req, res) => {
  const device = authorizedDevice(req, res);
  if (device) {
    res.json({ verified: eveyChannels.get(req.params.channelId).verified, admin: device.isAdmin, categories: device.categories });
  }
});

app.put("/evey/v2/channels/:channelId/devices/:deviceId", (req, res) => {
  const device = authorizedDevice(req, res);
  if (!device) {
    return;
  }
  const change = {};
  if (req.body?.token !== undefined) {
    const registration = hookRegistration({ platform: device.platform, token: req.body.token });
    if (!registration || (device.platform === "ios" && !/^[0-9a-fA-F]{32,200}$/.test(registration.token.replace(/ /g, "")))) {
      res.status(400).json({ error: "token is not valid" });
      return;
    }
    change.token = registration.token;
  }
  if (req.body?.categories !== undefined) {
    const wanted = sanitizeCategories(req.body.categories);
    change.categories = device.isAdmin ? wanted : wanted.filter((name) => !ADMIN_ONLY_CATEGORIES.has(name));
  }
  eveyChannels.updateDevice(req.params.channelId, req.params.deviceId, change);
  res.json({ categories: eveyChannels.device(req.params.channelId, req.params.deviceId).categories });
});

app.delete("/evey/v2/channels/:channelId/devices/:deviceId", (req, res) => {
  if (authorizedDevice(req, res)) {
    eveyChannels.removeDevice(req.params.channelId, req.params.deviceId);
    res.status(204).end();
  }
});

app.post("/evey/v2/channels/:channelId/devices/:deviceId/test", async (req, res) => {
  const device = authorizedDevice(req, res);
  if (!device) {
    return;
  }
  if (limited(testLimit, req.params.deviceId, 10)) {
    res.status(429).json({ error: "Too many test alerts. Try again later." });
    return;
  }
  const ios = device.platform === "ios";
  const creds = ios ? credentials() : null;
  const account = ios ? null : fcmAccount();
  if (!creds && !account) {
    res.status(503).json({ error: ios ? "APNs is not configured" : "Firebase is not configured" });
    return;
  }
  const message = { title: "Evey", subtitle: "", body: "Zelefin push alerts are working on this device.", itemId: "", seriesId: "", type: "test" };
  const result = await deliverDetailed(message, ios ? [device.token] : [], ios ? [] : [device.token], creds, account);
  if (result.expiredTokens.length > 0) {
    eveyChannels.removeDevice(req.params.channelId, req.params.deviceId);
    res.status(410).json({ error: "This phone's push token expired. Turn alerts off and on again." });
  } else if (result.delivered === 0) {
    res.status(502).json({ error: `${ios ? "Apple" : "Google"} did not accept the alert` });
  } else {
    res.json({ sent: true });
  }
});

const titleBroker = new TitleBroker();

/** Evey's webhooks carry ids only. Adds the title (from the Evey plugin) and the person (their own app told us). */
async function enrichChannelEvent(channelId, event) {
  const name = eveyEventName(event);
  if (!/^(playback\.started|media\.item\.added)$/.test(name)) {
    return event;
  }
  const payload = event.payload && typeof event.payload === "object" ? { ...event.payload } : {};
  const find = (...keys) => Object.entries(payload).find(([key]) => keys.includes(key.toLowerCase().replace(/[^a-z]/g, "")))?.[1];
  const itemId = String(find("mediaitemid", "itemid") || "");
  if (/^[A-Za-z0-9_-]{1,80}$/.test(itemId) && !find("title", "name")) {
    if (titleBroker.pluginAlive(channelId)) {
      await titleBroker.want(channelId, itemId);
    }
    const known = titleBroker.cached(channelId, itemId);
    if (known?.title) {
      payload.Title = known.title;
      if (known.type && !find("mediatype", "itemtype", "kind")) {
        payload.MediaType = known.type;
      }
    }
  }
  const person = eveyChannels.profileName(channelId, String(find("profileid") || ""));
  if (person && !find("username")) {
    payload.Username = person;
  }
  return { ...event, payload };
}


/** The Evey plugin asks what to look up. Held open up to 12 s, so a wanted title is answered at once. */
app.get("/evey/v2/channels/:channelId/wanted", async (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  if (!channel || !planSignatureOk(channel.ticketKey, req.get("X-Zelefin-Signature"), req.query.ts, Date.now(), "wanted", req.params.channelId)) {
    res.status(channel ? 403 : 404).json({ error: "Not allowed" });
    return;
  }
  res.json({ items: await titleBroker.poll(req.params.channelId, 12_000) });
});

/** The plugin's answer: the title Evey knows for an item. */
app.get("/evey/v2/channels/:channelId/title", (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  const item = String(req.query.i || "");
  const title = String(req.query.t || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160);
  const type = String(req.query.y || "").slice(0, 24);
  if (!channel || !/^[A-Za-z0-9_-]{1,80}$/.test(item) || !planSignatureOk(channel.ticketKey, req.get("X-Zelefin-Signature"), req.query.ts, Date.now(), "title", req.params.channelId, item, title, type)) {
    res.status(channel ? 403 : 404).json({ error: "Not allowed" });
    return;
  }
  titleBroker.store(req.params.channelId, item, title, type);
  res.status(204).end();
});

app.post("/evey/v2/hook/:channelId", async (req, res) => {
  const channel = eveyChannels.get(req.params.channelId);
  if (!channel) {
    res.status(404).json({ error: "Unknown hook" });
    return;
  }
  const signed = verifyEveySignature(
    channel.hookSecret,
    { timestamp: req.get("X-Evey-Timestamp"), delivery: req.get("X-Evey-Delivery"), signatureV2: req.get("X-Evey-Signature-V2") },
    req.rawBody,
  );
  if (!signed) {
    const missing = ["X-Evey-Timestamp", "X-Evey-Delivery", "X-Evey-Signature-V2"].filter((name) => !req.get(name));
    console.log(`evey: refused a channel delivery for ${req.params.channelId.slice(0, 6)} (${missing.length ? `missing ${missing.join(", ")}` : "signature or clock did not match"}; body ${req.rawBody ? req.rawBody.length : 0} bytes)`);
    res.status(401).json({ error: "Signature did not match" });
    return;
  }
  if (!eveyDeliveries.firstTime(req.params.channelId, req.get("X-Evey-Delivery"))) {
    res.status(200).json({ sent: 0, duplicate: true });
    return;
  }
  eveyChannels.markVerified(channel);
  console.log(`evey: signed channel delivery for ${req.params.channelId.slice(0, 6)}`);
  // One server cannot make the relay send more than 120 events a minute, whatever its phones count.
  const minute = Math.floor(Date.now() / 60_000);
  const counter = channelEventLimit.get(req.params.channelId);
  const count = counter && counter.minute === minute ? counter.count + 1 : 1;
  channelEventLimit.set(req.params.channelId, { minute, count });
  if (count > 120) {
    res.status(429).json({ error: "Too many events" });
    return;
  }
  const event = await enrichChannelEvent(req.params.channelId, req.body && typeof req.body === "object" ? req.body : {});
  const name = eveyEventName(event);
  const isTest = /(^|[._-])(ping|test)([._-]|$)/.test(name);
  const groups = new Map();
  const cutoff = Date.now() - DEVICE_TTL_MS;
  for (const [deviceId, device] of Object.entries(channel.devices)) {
    if (!(device.joined > cutoff)) {
      continue;
    }
    const message = isTest
      ? { title: "Evey", subtitle: "", body: "Zelefin notifications are on for this server.", itemId: "", seriesId: "", type: "test" }
      : eveyMessage(event, { label: "Evey", categories: device.categories, userId: device.userId, profileId: device.profileId, strictOwner: true, requiresAdmin: true, isAdmin: device.isAdmin });
    if (!message) {
      continue;
    }
    const key = JSON.stringify(message);
    const group = groups.get(key) || { message, ios: [], android: [], ids: new Map() };
    (device.platform === "ios" ? group.ios : group.android).push(device.token);
    group.ids.set(device.token, deviceId);
    groups.set(key, group);
  }
  if (groups.size === 0) {
    console.log(`evey: nobody to tell about ${name || "unknown event"} ${eveyEventShape(event)}`);
    res.json({ sent: 0 });
    return;
  }
  const creds = credentials();
  const account = fcmAccount();
  let sent = 0;
  for (const group of groups.values()) {
    const result = await deliverDetailed(group.message, creds ? group.ios : [], account ? group.android : [], creds, account);
    sent += result.delivered;
    for (const token of result.expiredTokens) {
      eveyChannels.removeDevice(req.params.channelId, group.ids.get(token));
    }
  }
  res.json({ sent });
});

function embyEvent(req) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const text = typeof req.body === "string" ? req.body : "";
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`zelefin-push on ${PORT} apns=${Boolean(credentials())} fcm=${Boolean(fcmAccount())}`);
});
