# Zelefin push (Node)

Hosted push sender for Zelefin. Jellyfin plugins POST to `https://push.zelefin.app/v1/send`. iOS tokens (`tokens`) go to Apple Push; Android tokens (`fcmTokens`) go to Firebase Cloud Messaging HTTP v1.

This is what runs in production. Do not put a `.p8` or a Firebase service-account JSON in git. Set environment variables on the host:

| Variable | Required | Meaning |
| --- | --- | --- |
| `APNS_KEY_ID` | for iOS | Key ID from Apple Developer → Keys |
| `APNS_TEAM_ID` | for iOS | Apple Team ID |
| `APNS_BUNDLE_ID` | no | Defaults to `app.zelefin.client` |
| `APNS_PRIVATE_KEY` | for iOS | PEM contents. `\n` is fine for newlines |
| `APNS_PRODUCTION` | no | `true` to try production APNs first. Sandbox is still tried |
| `FCM_SERVICE_ACCOUNT` | for Android | Firebase service-account JSON (raw or base64) |
| `FCM_SERVICE_ACCOUNT_FILE` | for Android | Path to that JSON, when the host mounts secrets as files |
| `FCM_PROJECT_ID` | no | Overrides `project_id` from the service account |
| `FCM_CHANNEL_ID` | no | Android notification channel. Defaults to `zelefin_alerts`, which the app creates |

Firebase service account: Firebase console → Project settings → Service accounts → Generate new private key. The Android app's `google-services.json` must come from the same Firebase project.

## Emby

Emby cannot run the Zelefin plugin, so the app registers each phone here and adds the returned address to the user's notifications in Emby (Webhooks).

| Route | Meaning |
| --- | --- |
| `POST /emby/v1/hooks` | `{ "platform": "ios" or "android", "token" }` → `{ "hookId", "url" }` |
| `PUT /emby/v1/hooks/:hookId` | Replace the phone's push token |
| `DELETE /emby/v1/hooks/:hookId` | Forget the phone |
| `POST /emby/v1/hook/:hookId` | Emby's webhook. JSON or multipart (`data` field). The event's `Title` becomes the alert, with the server name as its title |

## Silo

Silo's own push only reaches the Silo app, so Zelefin uses a personal webhook on the user's Silo profile instead. The routes match Emby's under `/silo/v1/`. Registration also takes an optional `label` (shown as the alert title), and `PUT /silo/v1/hooks/:hookId` takes the webhook's `signingSecret` once Silo has created it.

`POST /silo/v1/hook/:hookId` checks `X-Silo-Signature` (`t=…,v1=…`, HMAC-SHA256 of `"<t>.<body>"`) against the stored secret and refuses deliveries signed more than ten minutes ago. New episodes and request updates become alerts. Silo's native ids ride as `siloItemId` because they are not the Jellyfin-compatible ids the app browses with.

## Evey

Evey cannot push to apps and its plugins cannot see library or playback events, so Zelefin uses an Evey **webhook** (Admin → Webhooks). Every phone registers its own address, which an Evey administrator pastes into a new webhook together with that phone's signing secret.

| Route | Meaning |
| --- | --- |
| `POST /evey/v1/hooks` | `{ platform, token, label?, userId?, categories? }` → `{ hookId, url, signingSecret, manageKey, categories }`. The secret and key are shown once |
| `GET /evey/v1/hooks/:hookId` | `{ verified, categories }`; needs `Authorization: Bearer <manageKey>` |
| `PUT /evey/v1/hooks/:hookId` | Change `token`, `categories` or `label`; needs the manage key |
| `DELETE /evey/v1/hooks/:hookId` | Forget the phone; needs the manage key |
| `POST /evey/v1/hook/:hookId` | Evey's webhook |

Safety:

- Each delivery must carry `X-Evey-Signature-V2` (HMAC-SHA256 of `<timestamp>.<delivery id>.<body>`), checked in constant time with the phone's own secret. The older body-only `X-Evey-Signature` is not accepted, because it allows replays.
- A timestamp more than five minutes from the relay's clock is refused, and a delivery id is accepted once per phone for ten minutes, so a captured request cannot be sent again.
- Two secrets with two jobs: the **signing secret** goes to the Evey administrator, and the **manage key** stays on the phone. Anyone who only knows the webhook address cannot change or delete the phone. The manage key is stored as a SHA-256 hash.
- The relay makes no outbound request based on anything a caller sends. Apple tokens must be hex. Alert text is stripped of control characters and clipped, and item ids must be plain identifiers.
- A phone only gets the categories it asked for, and another user's request answers are dropped when the payload names a different requester. A phone gets at most 30 alerts a minute and each address may register 60 phones an hour (the relay trusts one reverse-proxy hop by default; set `TRUST_PROXY=0` to run without a proxy).
- Evey documents the event names but not every payload field, so fields are matched by name, loosely. The log records which events were ignored and the key names (never values) of their payloads. Run `npm test` for the signature, replay and permission tests.

The hook id is random and is the only secret in the address. Registrations live in `~/.zelefin-push/emby-hooks.json` and `silo-hooks.json`, outside the app folder so a redeploy keeps them. Set `ZELEFIN_PUSH_DATA_DIR` to move it, and `PUBLIC_URL` if the service is not at `https://push.zelefin.app`. A phone gets at most 30 alerts a minute.

`GET /healthz` returns `{ "ok": true, "apns": true, "fcm": true }` when at least one sender loaded. The process must bind `process.env.PORT`.

## Evey server channels (one webhook per server)

`POST /evey/v2/channels` makes a channel and returns its **ticket key** (kept in the Evey plugin `zelefin-push`),
its **hook secret** (typed into Evey's webhook) and the webhook URL `/evey/v2/hook/<channel>`. Phones join with
`POST /evey/v2/channels/<id>/devices` and a ticket made by the plugin (`evey-channels.js`):

- tickets are HMAC-signed by the plugin, last 10 minutes, are single-use, and name the Evey user and whether they were
  drawn on an administration slot; the relay never sees a login token and never calls the Evey server;
- a non-admin phone can't subscribe to `adminRequests`, `playback` or `server`, and is skipped for them even if its
  stored categories say otherwise;
- request answers go only to the phone whose user id matches the requester (ids that can't be matched are dropped,
  never broadcast);
- phones prove themselves again every few days (each app launch does); one not renewed for 60 days is skipped;
- webhook deliveries are verified (V2 signature, ±5 min, replay cache), rate limited to 120 events/min per channel;
  channel creation 10/h per address; manage keys are stored hashed.

The per-phone `/evey/v1/...` routes still work for servers without the plugin.
