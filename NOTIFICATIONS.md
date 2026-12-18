# Zelefin notifications

Install the plugin from Catalog using this repository, turn on the events you want, then sign in to Zelefin on iPhone, iPad, or Android and allow alerts. You do not need an Apple Developer account or a Firebase project.

```
https://raw.githubusercontent.com/rndllb/Zelefin-Plugin/main/manifest.json
```

The plugin posts device tokens to Zelefin’s push service (`https://push.zelefin.app/v1/send`). iOS tokens go to Apple Push; Android tokens go to Firebase Cloud Messaging. Apple and Firebase credentials stay with the app publisher. They are not pasted into this dashboard and they are not baked into the plugin DLL.

1. Dashboard → Plugins → Zelefin → Notifications. Leave the event toggles on (they default on).
2. Open Zelefin, sign in, allow notifications.
3. Click **Send a test alert to my devices**.

After that you only touch the notification toggles.

The server still sends each push. On the device, Zelefin can mute banners while the app is open, while a title is playing, and during quiet hours. Those switches are in the app’s device settings. A closed app still receives the alert on the lock screen outside quiet hours.

Built-in events:

- **Item added** — every Zelefin user. Movies send immediately. Episodes from the same season that arrive within the grouping window become one alert.
- **Session started** — admins, excluding the user who just connected.
- **Playback started** — admins, excluding whoever started playback.
- **User locked out** — admins and the locked user.
- **User message** — every Zelefin install signed in as that user, including a closed app.

Zelefin registers a device token after sign-in. Alerts leave this server through the publisher relay.

If this Jellyfin already has an Apple Push key saved from an earlier plugin version, that local key is still used for iOS. Android devices always go through the push service. New installs do not see those fields.

## Custom webhook

`POST /Zelefin/notification`

Headers:

```
Content-Type: application/json
Authorization: MediaBrowser Token="{apiKey}"
```

Create an API key under Dashboard → API Keys.

```json
[
  {
    "title": "string",
    "subtitle": "string",
    "body": "string",
    "userId": "jellyfin-user-guid",
    "username": "jellyfin-username",
    "isAdmin": false,
    "itemId": "optional-item-guid",
    "seriesId": "optional-series-guid"
  }
]
```

`title` and `body` are required unless `title` is omitted and `body` is set. Empty targeting sends to every registered device. `isAdmin` also sends to administrator devices. `itemId` opens that title in Zelefin.

### Notify everyone

```json
[
  {
    "title": "Library updated",
    "body": "New movies are ready"
  }
]
```

### Jellyfin webhook plugin

Add a generic destination. URL is the endpoint above. Example for Item Added if you prefer the webhook plugin over the built-in event:

```json
[
  {
    {{#if_equals ItemType 'Movie'}}
      "title": "{{{Name}}} ({{Year}}) added",
      "body": "Watch movie now",
      "itemId": "{{ItemId}}"
    {{/if_equals}}
    {{#if_equals ItemType 'Episode'}}
      "title": "{{{SeriesName}}} S{{SeasonNumber00}}E{{EpisodeNumber00}} added",
      "body": "Watch episode '{{{Name}}}' now",
      "itemId": "{{ItemId}}"
    {{/if_equals}}
  }
]
```

### Seerr

Settings → Notifications → Webhook. Enable the agent. Webhook URL is the endpoint above.

Issues (admins only):

```json
[
  {
    "title": "{{event}}",
    "body": "{{subject}}: {{message}}",
    "isAdmin": true
  }
]
```

Media available (everyone):

```json
[
  {
    "title": "{{subject}}",
    "body": "{{message}}"
  }
]
```


## Evey

Evey has no push for apps and its plugins can't see events, so alerts while Zelefin is closed use an Evey webhook:

1. Zelefin → Settings → Notifications → **Alerts When Zelefin Is Closed**. Allow notifications and turn it on.
2. In Evey, an administrator opens Admin → Webhooks → Create Webhook, pastes the **URL** and **Secret** Zelefin shows, and ticks only the events Zelefin lists.
3. Press **Test**. The phone gets an alert and Zelefin's status turns to Connected.

The secret signs every delivery, so the push service ignores anything that isn't from your server. While Zelefin is open it also checks Evey's own notification bell, so titles arrive either way. See `relay-node/README.md` for the details.
