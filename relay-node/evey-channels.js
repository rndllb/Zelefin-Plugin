import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { EVEY_CATEGORIES, normalizeId, sanitizeCategories } from "./evey.js";

const CHANNEL_ID = /^[A-Za-z0-9_-]{22}$/;
const DEVICE_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_CHANNELS = 5_000;
const MAX_DEVICES = 2_000;
const MAX_TICKET_AGE_SECONDS = 15 * 60;
/** A phone that has not proven itself again (every app launch does) for this long stops getting alerts. */
export const DEVICE_TTL_MS = 60 * 24 * 3_600_000;
const NONCE_WINDOW_MS = 20 * 60_000;

/** Categories that tell one person what others are doing: only a device whose owner proved to be an administrator gets them. */
export const ADMIN_ONLY_CATEGORIES = new Set(["adminRequests", "playback", "server"]);

const b64 = (data) => Buffer.from(data).toString("base64url");
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");

/**
 * Tickets are made by the Zelefin plugin inside an Evey server: `z1.<payload>.<mac>`, where the payload is JSON
 * `{c: channel id, u: Evey user id, a: 1 when drawn on an administration surface, e: expiry, n: nonce}` and the mac is
 * HMAC-SHA256 of `z1.<payload>` made with the channel's ticket key. Evey tells the plugin who is looking, so a valid
 * ticket is proof that this Evey server vouches for that user, with no login token ever leaving the phone's session.
 */
export function verifyTicket(ticketKey, ticket, channelId, now = Date.now()) {
  const parts = String(ticket || "").split(".");
  if (parts.length !== 3 || parts[0] !== "z1" || !ticketKey || parts[1].length > 600 || parts[2].length !== 43) {
    return null;
  }
  const expected = crypto.createHmac("sha256", ticketKey).update(`z1.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(expected, given)) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const expiry = Number(payload?.e);
  const seconds = now / 1000;
  if (payload?.c !== channelId || !Number.isFinite(expiry) || expiry < seconds || expiry > seconds + MAX_TICKET_AGE_SECONDS) {
    return null;
  }
  if (typeof payload.u !== "string" || payload.u.length < 3 || payload.u.length > 80 || typeof payload.n !== "string" || payload.n.length < 8 || payload.n.length > 64) {
    return null;
  }
  return { userId: payload.u, profileId: typeof payload.p === "string" ? payload.p.slice(0, 80) : "", isAdmin: payload.a === 1, nonce: payload.n, expiry };
}

/**
 * Evey servers (channels) and the phones joined to each. A channel has two secrets and a webhook:
 *  - `ticketKey` is shared with the plugin only; it signs the tickets that let a phone join.
 *  - `hookSecret` is typed into the Evey webhook by the administrator and signs Evey's deliveries.
 * A device's `manageHash` is the hash of the key that stays on the phone.
 */
export class EveyChannelStore {
  constructor(file) {
    this.file = file;
    this.channels = new Map();
    this.nonces = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const [id, channel] of Object.entries(saved.channels || {})) {
        if (CHANNEL_ID.test(id) && channel?.ticketKey && channel?.hookSecret) {
          this.channels.set(id, { devices: {}, profiles: {}, ...channel });
        }
      }
    } catch {
      // No file yet: start empty.
    }
  }

  create() {
    if (this.channels.size >= MAX_CHANNELS) {
      return null;
    }
    const id = crypto.randomBytes(16).toString("base64url");
    const channel = {
      ticketKey: crypto.randomBytes(32).toString("hex"),
      hookSecret: crypto.randomBytes(32).toString("hex"),
      created: new Date().toISOString(),
      verified: false,
      devices: {},
      profiles: {},
    };
    this.channels.set(id, channel);
    return this.save() ? { id, channel } : (this.channels.delete(id), null);
  }

  get(id) {
    return CHANNEL_ID.test(String(id)) ? this.channels.get(id) || null : null;
  }

  /** True when [presented] is the channel's ticket key (the plugin asking about its own channel). */
  isTicketKey(channel, presented) {
    const expected = Buffer.from(channel.ticketKey);
    const actual = Buffer.from(String(presented || ""));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  markVerified(channel) {
    if (!channel.verified) {
      channel.verified = true;
      this.save();
    }
  }

  /** True the first time a ticket's nonce is seen: a ticket joins one phone once. */
  useNonce(channelId, nonce, now = Date.now()) {
    for (const [key, at] of this.nonces) {
      if (now - at > NONCE_WINDOW_MS) {
        this.nonces.delete(key);
      } else {
        break;
      }
    }
    const key = `${channelId}:${nonce}`;
    if (this.nonces.has(key) || this.nonces.size > 100_000) {
      return false;
    }
    this.nonces.set(key, now);
    return true;
  }

  /** Adds a phone, replacing an earlier registration of the same token. Returns the device id and the manage key. */
  addDevice(channelId, { platform, token, userId, profileId, isAdmin, categories }) {
    const channel = this.get(channelId);
    if (!channel) {
      return null;
    }
    for (const [existingId, existing] of Object.entries(channel.devices)) {
      if (existing.token === token) {
        delete channel.devices[existingId];
      }
    }
    if (Object.keys(channel.devices).length >= MAX_DEVICES) {
      return null;
    }
    const deviceId = crypto.randomBytes(16).toString("base64url");
    const manageKey = crypto.randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    channel.devices[deviceId] = { platform, token, userId, profileId, isAdmin, categories, manageHash: sha256(manageKey), created: now, updated: now, joined: Date.now() };
    return this.save() ? { deviceId, manageKey } : (delete channel.devices[deviceId], null);
  }

  /** A person's own display name, kept under their (ticket-verified) profile id, so nobody can name anyone else. */
  setProfileName(channelId, profileId, name) {
    const channel = this.get(channelId);
    const key = normalizeId(profileId);
    const clean = String(name || "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 40);
    if (!channel || !key || !clean || channel.profiles[key] === clean) {
      return;
    }
    if (Object.keys(channel.profiles).length < MAX_DEVICES) {
      channel.profiles[key] = clean;
      this.save();
    }
  }

  profileName(channelId, profileId) {
    return this.get(channelId)?.profiles?.[normalizeId(profileId)] || "";
  }

  device(channelId, deviceId) {
    const channel = this.get(channelId);
    return channel && DEVICE_ID.test(String(deviceId)) ? channel.devices[deviceId] || null : null;
  }

  authorize(channelId, deviceId, presented) {
    const device = this.device(channelId, deviceId);
    if (!device || !presented) {
      return false;
    }
    const expected = Buffer.from(device.manageHash, "hex");
    const actual = Buffer.from(sha256(presented), "hex");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  updateDevice(channelId, deviceId, change) {
    const device = this.device(channelId, deviceId);
    if (!device) {
      return false;
    }
    if (change.token) {
      device.token = change.token;
    }
    if (change.categories) {
      device.categories = sanitizeCategories(change.categories);
    }
    device.updated = new Date().toISOString();
    this.save();
    return true;
  }

  removeDevice(channelId, deviceId) {
    const channel = this.get(channelId);
    if (channel && channel.devices[deviceId]) {
      delete channel.devices[deviceId];
      this.save();
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ channels: Object.fromEntries(this.channels) }), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
      return true;
    } catch (error) {
      console.warn(`evey channels not saved: ${error.message}`);
      return false;
    }
  }
}

export { EVEY_CATEGORIES, b64 };

/**
 * The plugin inside Evey fetches names for the relay: it long-polls `wanted`, looks the items up in Evey and answers
 * with `title`. Each request is signed with the channel's ticket key and a timestamp (HMAC-SHA256, hex).
 */
export function planSignature(ticketKey, ...parts) {
  return crypto.createHmac("sha256", ticketKey).update(parts.join(".")).digest("hex");
}

export function planSignatureOk(ticketKey, presented, timestamp, now, ...parts) {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > 300 || !/^[0-9a-f]{64}$/.test(String(presented || ""))) {
    return false;
  }
  const expected = Buffer.from(planSignature(ticketKey, ...parts, timestamp), "hex");
  return crypto.timingSafeEqual(expected, Buffer.from(presented, "hex"));
}

/** Short-lived titles the plugin supplied, and the ids it is still wanted to look up. Memory only. */
export class TitleBroker {
  constructor() {
    this.titles = new Map();
    this.wanted = new Map();
    this.waiters = new Map();
    this.pending = new Map();
    this.lastPoll = new Map();
  }

  cached(channelId, itemId, now = Date.now()) {
    const hit = this.titles.get(`${channelId}:${itemId}`);
    return hit && now - hit.at < 10 * 60_000 ? hit : null;
  }

  store(channelId, itemId, title, type, now = Date.now()) {
    if (this.titles.size > 20_000) {
      this.titles.clear();
    }
    this.titles.set(`${channelId}:${itemId}`, { title, type, at: now });
    for (const done of this.pending.get(`${channelId}:${itemId}`) || []) {
      done();
    }
    this.pending.delete(`${channelId}:${itemId}`);
  }

  /** True when a plugin has asked for work within the last minute, so waiting for it is worth a moment. */
  pluginAlive(channelId, now = Date.now()) {
    return now - (this.lastPoll.get(channelId) || 0) < 60_000;
  }

  /** Waits (at most [ms]) for the plugin to supply this item's title. */
  want(channelId, itemId, ms = 3000) {
    if (this.cached(channelId, itemId)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const key = `${channelId}:${itemId}`;
      const timer = setTimeout(() => {
        const list = (this.pending.get(key) || []).filter((entry) => entry !== done);
        list.length ? this.pending.set(key, list) : this.pending.delete(key);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pending.set(key, [...(this.pending.get(key) || []), done]);
      const set = this.wanted.get(channelId) || new Set();
      set.add(itemId);
      this.wanted.set(channelId, set);
      this.wake(channelId);
    });
  }

  wake(channelId) {
    const waiter = this.waiters.get(channelId);
    const ids = [...(this.wanted.get(channelId) || [])];
    if (waiter && ids.length) {
      this.wanted.delete(channelId);
      this.waiters.delete(channelId);
      clearTimeout(waiter.timer);
      waiter.respond(ids);
    }
  }

  /** The plugin's long poll: answers at once when something is wanted, otherwise after [ms]. */
  poll(channelId, ms, now = Date.now()) {
    this.lastPoll.set(channelId, now);
    if (this.lastPoll.size > 5000) {
      this.lastPoll.clear();
    }
    return new Promise((resolve) => {
      const old = this.waiters.get(channelId);
      if (old) {
        clearTimeout(old.timer);
        old.respond([]);
      }
      const timer = setTimeout(() => {
        this.waiters.delete(channelId);
        resolve([]);
      }, ms);
      this.waiters.set(channelId, { timer, respond: resolve });
      this.wake(channelId);
    });
  }
}
