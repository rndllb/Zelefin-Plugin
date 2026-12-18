import crypto from "node:crypto";
import { HookStore } from "./hooks.js";

const MAX_SKEW_SECONDS = 300;
const SEEN_WINDOW_MS = 10 * 60_000;
const ID_SAFE = /^[A-Za-z0-9._:-]{1,80}$/;

/** What each category of alert covers. A phone only receives the categories it asked for. */
export const EVEY_CATEGORIES = {
  library: ["media.item.added"],
  requests: ["media.request.answered", "media.request.available"],
  adminRequests: ["media.request.created"],
  playback: ["playback.started"],
  server: ["backup.failed", "plugin.error", "library.prune.suspended", "transcode.failed", "transcoding.derived_cache_full"],
};

export const EVEY_DEFAULT_CATEGORIES = ["library", "requests"];

export function sanitizeCategories(value) {
  const list = Array.isArray(value) ? value : [];
  return [...new Set(list.map(String).filter((name) => Object.hasOwn(EVEY_CATEGORIES, name)))];
}

/**
 * Phones registered for Evey alerts. Every phone gets its own address and its own signing secret.
 *
 * Two secrets protect a phone, and they do different jobs:
 *  - the signing secret goes to the Evey administrator, who types it into the webhook. It lets the relay
 *    tell Evey's deliveries from anyone else's, and never leaves the relay and Evey afterwards.
 *  - the manage key stays on the phone. Changing the phone's push token, categories or deleting it needs it,
 *    so someone who only knows the webhook address (the admin, a log line) cannot do any of that.
 * The manage key is stored as a hash, so a leaked hooks file cannot be used to change a phone.
 */
export class EveyHookStore extends HookStore {
  createEvey({ platform, token, label, userId, categories }) {
    const manageKey = crypto.randomBytes(32).toString("base64url");
    const signingSecret = crypto.randomBytes(32).toString("hex");
    const id = this.create({ platform, token, label });
    if (!id) {
      return null;
    }
    const hook = this.hooks.get(id);
    hook.signingSecret = signingSecret;
    hook.manageHash = hashKey(manageKey);
    hook.userId = userId || "";
    hook.categories = categories;
    hook.verified = false;
    return this.save() ? { id, manageKey, signingSecret } : (this.hooks.delete(id), null);
  }

  /** True when [presented] is this hook's manage key. */
  authorize(id, presented) {
    const hook = this.get(id);
    if (!hook?.manageHash || !presented) {
      return false;
    }
    const expected = Buffer.from(hook.manageHash, "hex");
    const actual = Buffer.from(hashKey(presented), "hex");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  updateEvey(id, { token, categories, label }) {
    const hook = this.get(id);
    if (!hook) {
      return false;
    }
    if (token) {
      hook.token = token;
    }
    if (categories) {
      hook.categories = categories;
    }
    if (label !== undefined) {
      hook.label = label;
    }
    hook.updated = new Date().toISOString();
    this.save();
    return true;
  }

  markVerified(id) {
    const hook = this.get(id);
    if (hook && !hook.verified) {
      hook.verified = true;
      this.save();
    }
  }
}

function hashKey(key) {
  return crypto.createHash("sha256").update(String(key)).digest("hex");
}

/** Remembers delivery ids for ten minutes, so a captured request cannot be replayed inside the clock window. */
export class SeenDeliveries {
  constructor() {
    this.seen = new Map();
  }

  /** True the first time an id is offered for a hook, false for a repeat. */
  firstTime(hookId, deliveryId, now = Date.now()) {
    for (const [key, at] of this.seen) {
      if (now - at > SEEN_WINDOW_MS) {
        this.seen.delete(key);
      } else {
        break;
      }
    }
    const key = `${hookId}:${deliveryId}`;
    if (this.seen.has(key)) {
      return false;
    }
    if (this.seen.size > 200_000) {
      return false;
    }
    this.seen.set(key, now);
    return true;
  }
}

/**
 * Checks Evey's `X-Evey-Signature-V2`: `sha256=` + HMAC-SHA256 of `<timestamp>.<delivery id>.<body>` made with the
 * webhook's secret, and refuses a timestamp more than five minutes from this clock. The older `X-Evey-Signature`
 * covers the body only, so it is not accepted: a captured request could be sent again.
 */
export function verifyEveySignature(secret, headers, rawBody, now = Date.now()) {
  const timestamp = String(headers.timestamp || "");
  const delivery = String(headers.delivery || "");
  const signature = String(headers.signatureV2 || "");
  if (!secret || !rawBody || !/^\d{9,12}$/.test(timestamp) || !delivery || delivery.length > 200) {
    return false;
  }
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) {
    return false;
  }
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signature);
  if (!match) {
    return false;
  }
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${delivery}.`).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(match[1], "hex"));
}

// Evey documents the event names but not the field names of each payload, so every lookup is by name,
// ignoring case and separators, and in the event's own fields or the `payload` / `data` object inside it.
function norm(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function field(event, ...names) {
  const wanted = names.map(norm);
  const scopes = [event, event?.payload, event?.data, event?.payload?.item, event?.payload?.media, event?.payload?.request, event?.payload?.user];
  for (const scope of scopes) {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
      continue;
    }
    for (const [key, value] of Object.entries(scope)) {
      if (wanted.includes(norm(key)) && (typeof value === "string" || typeof value === "number") && String(value).trim()) {
        return String(value).trim();
      }
    }
  }
  return "";
}

export function eveyEventName(event) {
  return field(event, "event", "event_type", "type", "name").toLowerCase();
}

/** The names a payload's keys use, for the log, never their values. */
export function eveyEventShape(event) {
  const keys = (object) => (object && typeof object === "object" && !Array.isArray(object) ? Object.keys(object).slice(0, 30).join(",") : "");
  return `keys=[${keys(event)}] payload=[${keys(event?.payload || event?.data)}]`;
}

function clip(text, limit) {
  const plain = String(text).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return plain.length > limit ? `${plain.slice(0, limit - 1)}…` : plain;
}

function safeId(value) {
  return ID_SAFE.test(value) ? value : "";
}

/**
 * The alert for one webhook event, or null when this phone should not hear about it: the event is not one it
 * asked for, or it is another user's request answer. [hook] is the stored registration.
 */
/** An Evey user id without its `usr-`/`prf-` prefix, dashes or case, so the same id in two spellings compares equal. */
export function normalizeId(value) {
  return String(value || "").toLowerCase().replace(/^(usr|prf)-/, "").replace(/-/g, "");
}

export function eveyMessage(event, hook) {
  const name = eveyEventName(event);
  const categories = hook.categories?.length ? hook.categories : EVEY_DEFAULT_CATEGORIES;
  const category = Object.keys(EVEY_CATEGORIES).find((key) => EVEY_CATEGORIES[key].includes(name));
  if (!category || !categories.includes(category)) {
    return null;
  }
  // Devices joined through the plugin carry a proven admin flag; what they may hear is decided by it, not by their choice.
  if (hook.requiresAdmin && ["adminRequests", "playback", "server"].includes(category) && !hook.isAdmin) {
    return null;
  }
  const title = clip(field(event, "title", "name", "media_title", "item_title", "series_title", "subject"), 120);
  const itemId = safeId(field(event, "media_item_id", "mediaitemid", "item_id", "itemid"));
  const user = clip(field(event, "username", "user_name", "display_name", "profile_name", "requested_by_name"), 60);
  const kind = field(event, "media_type", "item_type", "kind");
  const label = clip(hook.label || "Evey", 60);
  const make = (heading, body) => ({
    title: heading,
    subtitle: "",
    body: clip(body, 240),
    itemId,
    seriesId: "",
    type: name,
  });

  switch (name) {
    case "media.item.added": {
      const what = /episode/i.test(kind) ? "New episode" : /series|tv|show/i.test(kind) ? "New series" : /album|music/i.test(kind) ? "New album" : /movie|film/i.test(kind) ? "New movie" : "New in library";
      return make(label, title ? `${what}: ${title}` : "Something new was added to the library.");
    }
    case "media.request.answered":
    case "media.request.available": {
      // A request answer is for whoever made the request, not for every phone on the server.
      const owner = field(event, "requested_by", "requester_id", "requested_by_id", "user_id", "userid");
      if (hook.strictOwner) {
        // A server channel shares one webhook between many phones, so an answer goes only to a phone whose user id
        // matches the requester's. When the ids cannot be matched the answer is dropped, never broadcast.
        const wanted = [hook.userId, hook.profileId].map(normalizeId).filter(Boolean);
        if (!owner || !wanted.includes(normalizeId(owner))) {
          return null;
        }
      } else {
        // Ids look like `usr-…` or `prf-…`; only compare like with like, so an id of another kind never hides your own answer.
        const sameKind = owner.split("-")[0] === String(hook.userId || "").split("-")[0];
        if (hook.userId && owner && sameKind && owner !== hook.userId) {
          return null;
        }
      }
      const subject = title || "Your request";
      return name === "media.request.available"
        ? make(label, `${subject} is ready to watch.`)
        : make(label, `Your request for ${subject} was ${/declin|reject|den/i.test(field(event, "status", "decision", "answer")) ? "declined" : "answered"}.`);
    }
    case "media.request.created":
      return make(label, `${user || "Someone"} requested ${title || "a title"}.`);
    case "playback.started":
      return { ...make("Now playing", `${user || "Someone"} started ${title || "a title"}.`), itemId };
    case "backup.failed":
      return make(label, "A backup failed on your server.");
    case "plugin.error":
      return make(label, `A plugin reported an error${title ? `: ${title}` : "."}`);
    case "library.prune.suspended":
      return make(label, "A library lost many files at once, so deletions are on hold until you confirm.");
    case "transcode.failed":
      return make(label, `A transcode failed${title ? ` for ${title}` : ""}.`);
    case "transcoding.derived_cache_full":
      return make(label, "The subtitle store is nearly out of space.");
    default:
      return null;
  }
}
