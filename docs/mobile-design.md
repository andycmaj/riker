# Riker on a phone

This is a design. Nothing in it is built yet. The owner approves it before
the build starts.

The owner talks to Riker from a phone, away from the desk. The phone reaches
the Riker that already runs on the owner's Mac, over the owner's Tailscale
network (tailnet). The first release has Chat mode only: the Home
conversation with the Assistant. Board mode, task Canvases and project
managers are out of scope.

There is no public endpoint and no hosted relay. If the Mac is asleep or
Riker is not running, the phone cannot reach Riker, and the client says so.

## The picture

```
 phone (PWA)                       owner's Mac
 ┌──────────────┐   tailnet    ┌───────────────────────────────────────────┐
 │ Chat page    │──HTTPS──────▶│ tailscaled: tailscale serve :8443          │
 │ outbox,      │◀─SSE─────────│   TLS, identity headers                    │
 │ cached turns │              │        │ http://127.0.0.1:7438             │
 └──────────────┘              │        ▼                                   │
                               │ Riker process (TUI + engine)               │
                               │   @riker/mobile plugin: Bun.serve          │
                               │     /api/home/say   ─▶ desk.say(Home)      │
                               │     /api/home/stream ◀─ turns table watch  │
                               │     /api/holds      ─▶ runMove             │
                               │   Assistant: claude -p, as today           │
                               └───────────────────────────────────────────┘
```

The phone is one more place the owner talks from, like the Slack remote
(`docs/slack-remote.md`). A line from the phone goes into Home with the
author `you via Phone` (`heardVia("Phone")`). The Assistant answers it in
the same session, with the same tools and rules. The transcript already
tells the Assistant to answer a line heard elsewhere in a few short lines.

## Access over Tailscale

Riker listens on `127.0.0.1` only, on `mobile.port` (7438 by default).
Nothing listens on the Mac's Wi-Fi or Tailscale address.

`tailscale serve` puts that port on the tailnet:

```
tailscale serve --bg --https=8443 http://127.0.0.1:7438
```

The phone opens `https://<mac>.<tailnet>.ts.net:8443/`. Tailscale gives the
name a real TLS certificate and renews it. The page is a secure context, so
the browser allows a service worker and a home screen install.

Riker never runs `tailscale funnel`. Funnel puts a port on the public
internet, and this design has no public endpoint.

`riker install mobile` writes the serve rule, `riker uninstall mobile`
removes it, and `riker install mobile --check` reads it back from
`tailscale serve status --json`. It is one more entry in the `core/install.ts`
registry, so the owner never types the serve command by hand. Port 8443
keeps port 443 free for anything else the owner serves.

A Unix socket target was set aside. Tailscale's docs say that serving a Unix
socket needs root, and Riker does not run as root.

## Who can connect

Three gates, in order. A request must pass all of them.

1. The tailnet. Only devices on the owner's tailnet reach port 8443. The
   owner is the tailnet's only user, so the setup needs no access rule (ACL
   grant). If another user joins later, an ACL grant limits port 8443 to the
   owner's own devices.
2. The Tailscale user. `tailscale serve` adds `Tailscale-User-Login` to each
   request, and removes any copy the client sent. Riker refuses a request
   whose login is not in `mobile.logins`. By default the list is the login
   that `tailscale status --json` gives for this Mac. Tagged devices get no
   identity header, so Riker refuses them.
3. The paired device. The request carries a device token that Riker issued
   when the owner paired that phone (below). The owner can revoke one phone
   without touching the others.

The trust boundary is the owner's macOS account. A process on the Mac that
runs as the owner can reach `127.0.0.1:7438` and can forge the identity
header. That process can already write `riker.db` and run `riker-tools`, so
the header adds no new power to it. The device token is still needed.

## How the client is authenticated

Pairing gives a phone its device token.

1. The owner runs `riker mobile pair`, or the palette command "Pair a
   phone". Riker shows a QR code and an eight-letter code. The QR code holds
   `https://<mac>.<tailnet>.ts.net:8443/pair#<secret>`.
2. The owner scans the code with the phone, or opens the page and types the
   code. The secret is in the URL fragment, so no server log or proxy sees
   it in a request line.
3. The page posts the secret and a device name. Riker makes sure that the
   secret is unused and less than 10 minutes old, and that the request
   passed gates 1 and 2.
4. Riker stores a new `devices` row and sets the token as a cookie:
   `HttpOnly`, `Secure`, `SameSite=Strict`, one year. The row keeps only the
   SHA-256 hash of the token.

The `devices` table holds the id, the name, the token hash, the Tailscale
login at pairing, `created_at`, `last_seen_at` and `revoked_at`. The
`mobile` status line and `riker mobile devices` list the rows.
`riker mobile revoke <id>` ends one at once: its open stream closes.

Every request after pairing must carry a live token, and its Tailscale login
must match the login stored at pairing. A write (`POST`, `DELETE`) must also
carry an `Origin` header equal to the served origin. This stops a page on
another site from posting through the phone's cookie.

## The API Riker adds

All paths are under the served origin. Every `/api` path needs the three
gates. The static files need gates 1 and 2, so a phone can load the pairing
page before it has a token.

| Method and path | What it does |
| --- | --- |
| `GET /`, `/app.js`, `/app.css`, `/manifest.webmanifest`, `/sw.js`, `/icon.png` | The client. |
| `POST /api/pair` | `{secret, name}`: pairs this phone and sets the cookie. |
| `GET /api/me` | The device, the owner's login, the Riker version and the Mac's name. |
| `GET /api/home/turns?before=<id>&limit=<n>` | Home's turns, oldest first, at most 100. Without `before`, the newest ones. |
| `POST /api/home/say` | `{text, clientId}`: says the line in Home. Answers `202 {turnId}`. |
| `GET /api/home/stream?after=<id>` | The Chat stream as Server-Sent Events (below). |
| `GET /api/holds` | Moves held for the owner's yes. |
| `POST /api/holds/<id>` | `{answer: "yes" \| "no"}`: runs or drops a held move. |
| `DELETE /api/devices/self` | Unpairs this phone. |

A turn goes out as JSON with the fields the phone needs and nothing else:

```json
{
  "id": 4812,
  "role": "agent",
  "author": "assistant",
  "body": "Started RIKER-0480 ...",
  "steps": ["riker-tools move start RIKER-0480"],
  "status": "done",
  "startedAt": "2026-12-20T18:02:11Z",
  "finishedAt": "2026-12-20T18:02:19Z"
}
```

`say` is safe to repeat. The server keeps each `clientId` for a day. A
second `say` with the same id says nothing new. It answers with the first
turn's id. The phone can retry after a dropped answer without a double
line in Home.

`say` calls `ctx.say(home.id, text, heardVia("Phone"))` from the plugin's
`ConnectorContext`, the same call the Slack remote uses. The line is the
owner's turn, so it runs at once and the day's spend cap does not hold it.

## How the Chat stream reaches the phone

The stream is Server-Sent Events (SSE): one long HTTP response that the
server writes events into. The phone sends with plain `POST` requests, so a
one-way stream is enough. The browser's `EventSource` reconnects by itself,
and SSE passes through `tailscale serve` as ordinary HTTP.

The Assistant's answer is not streamed word by word today. While a turn
runs, `think()` writes each tool step onto the turn row (`turns.steps`). The
answer lands at the end of the turn. The phone shows the same thing the TUI shows: the
steps as they come, then the answer.

The server watches the `turns` table the way the TUI does. While at least
one stream is open, it reads `tableVersion("turns")` every 250 ms. If the
number moves, the server reads Home's newest turns. It compares each turn
with what it last sent: the id, the status, the number of steps, the length
of the body and `finished_at`. It sends each changed turn whole. No stream open means no
polling.

Events:

| Event | Data |
| --- | --- |
| `hello` | `{latestTurnId, working}`, sent first on each connect. |
| `turn` | A turn, new or changed. |
| `hold` | A move held for the owner's yes. |
| `hold-gone` | `{id}`: a hold ran, was dropped, or lapsed. |
| `status` | `{working, queued}`: whether a Home turn runs or waits. |

The server sends a comment line every 15 seconds. This keeps `Bun.serve`'s
idle timeout and any proxy from closing a quiet stream. Each event's `id`
is the turn id, so a reconnect sends `Last-Event-ID` and gets every turn
after it.

If the page goes to the background, the phone's browser stops its network
after a short time. When the page is
visible again, the client reads `turns?after=<last id>`, then opens
the stream again. The stream is for a page in use, not for alerts.

## Held moves

A turn that answers a phone line asks for moves as `assistant via Phone`
(`askedVia("Phone")`, through `RIKER_ASKED_BY`). The moves that start or end
work wait for the owner's yes, as they do for Slack. These moves are
`start`, `stop`, `done`, `ignore` and `project_archive`.

The phone shows a hold as a card with Yes and No buttons, under the answer
that asked for it. An example is "Stop the agent on RIKER-0012 (fix the
flaky test)?". Yes posts to `/api/holds/<id>`, and the plugin runs the move
with `ctx.runMove(verb, args, heardVia("Phone"))`. The result shows on the
card, and Home gets a note. A hold lapses after 10 minutes. Only a request
that passed the three gates can answer a hold, so the model cannot confirm
for the owner.

The hold store is in `@riker/slack` today (`confirm.ts`), and plugins never
import each other. The build moves the store into core (`core/holds.ts`),
keyed by place. Slack and the phone then share one store, and each plugin
keeps its own guard and its own way to ask.

## When the Mac is asleep or offline

The design adds no relay, so nothing reaches Riker while the Mac cannot.
The client tells the owner which case it is.

| Case | What the phone sees | What happens to a line typed then |
| --- | --- | --- |
| Riker runs, the Mac is awake | Live chat. | Sent at once. |
| The Mac is awake, Riker is not running | `tailscale serve` answers 502. The page says "Riker is not running on <mac>." | Kept in the outbox. |
| The Mac is asleep or off the network | Requests time out. The page says "Cannot reach <mac>. Last seen 14:05." | Kept in the outbox. |
| The phone has no network | The page loads from the service worker cache. | Kept in the outbox. |

The client keeps the newest 100 Home turns in IndexedDB, so the owner can
read the last conversation while the Mac is out of reach.

The outbox holds each unsent line with its `clientId` and the time it was
typed. When Riker answers again, a line less than 10 minutes old goes
without a tap. An older line waits as "not sent" with Send and Delete
buttons. An old "yes, stop it" must not run hours later without the owner
seeing it again.

If the Mac goes to sleep during a Home turn, the turn stops with the Mac.
The turn goes on after the Mac wakes. The phone reads the result on its next connect.

The owner's Mac is a laptop, and it sleeps when the lid closes. While it
sleeps, the phone cannot reach Riker. Riker cannot wake a sleeping Mac over
Tailscale, because wake for network access works only on the local network.

The design offers `mobile.keepAwake` for a Mac with its lid open:

- `power` (the default): while Riker runs, it runs `caffeinate -s -w <pid>`.
  The Mac does not sleep from being idle while it is on AC power.
- `always`: `caffeinate -i -w <pid>`. The Mac does not sleep from being
  idle, also on battery.
- `off`: Riker does not change sleep.

If Riker exits or crashes, `-w <pid>` ends the assertion. The Mac then
sleeps as usual.

A closed lid sleeps the Mac in all three modes, unless the Mac is on power
with an external display. Riker does not change that, because it needs root
(`sudo pmset -a disablesleep 1`). The setup doc tells the owner this, and the
phone's "Cannot reach" page says "The Mac is asleep or off the network".

## Client options

The first client is for Android, in Chrome. iOS comes later, and nothing in
the design is Android-only.

| | Web page served by Riker | PWA served by Riker | Native Android app (Kotlin, or Expo) | SSH to tmux (Termux, JuiceSSH) | Slack remote |
| --- | --- | --- | --- | --- | --- |
| Exists today | No | No | No | Yes | Yes |
| Install | A bookmark | Chrome's Install app | An APK to sideload, or the Play Store | An SSH app and keys | Slack |
| Full screen, own icon | No | Yes | Yes | Yes | No |
| Shows the last chat offline | No | Yes | Yes | No | Yes, in Slack |
| Outbox while out of reach | No | Yes | Yes | No | Slack holds it |
| Updates | With Riker | With Riker | A new APK per change | None needed | None needed |
| Alerts with the page closed | No | Only with Web Push (a later step) | Firebase Cloud Messaging, through Google's servers | No | Yes, Slack's |
| Code to keep | One page | One page and a service worker | A second app in a second language | None | Exists |
| Fit for chat on a phone | Good | Good | Best | Poor: the TUI is not phone-sized | Good, but it goes through Slack |

Recommendation: a PWA served by Riker.

- It ships inside Riker. A new Riker version is a new client on the next
  load, with no store review and no second release line.
- It gets what a phone chat needs: its own icon, full screen, an offline
  copy of the last conversation and an outbox.
- It needs nothing outside the tailnet. A native app needs a build and
  signing setup, and Google's push service for alerts. Alerts are not in the
  first release, and they cost more than the rest of the client.
- It is small. Chat mode is one list and one text box.
- It moves to iOS with no new code. Safari installs the same page from Add
  to Home Screen.

The Slack remote stays. It is the way to get alerts today (`remote.notify`).
It also works on a device with no tailnet.

## The client

One page, in plain TypeScript with no framework: a header, the turn list and
a text box.

- The header shows the Mac's name, a link mark (connected, connecting, out of
  reach), and "working" while a Home turn runs.
- Each turn is a bubble, as in `components/chat-bubbles.tsx`: the owner's
  lines on the right, the Assistant's on the left. A running turn shows its
  steps as one line each, then its answer.
- Answers are Markdown. The client renders them with `marked` and cleans the
  HTML with `DOMPurify`, because an answer can quote text from a PR or a
  Slack message. The page sends a strict Content-Security-Policy: no inline
  script, and `connect-src 'self'`.
- A `RIKER-` ref shows as plain text. A link from a ref goes to Board mode,
  which is out of scope.
- Older turns load when the owner scrolls up (`turns?before=`).
- The text box sends on the send button, not on Enter, because a phone
  keyboard's Enter is a new line.

`Bun.serve` serves the page through Bun's HTML import (`import page from
"./index.html"`), which bundles its script and style. `script/compile.ts`
then embeds the bundle in `dist/riker`. Build step 1 makes sure that the
compiled binary serves it.

## Where the code goes

A new package, `@riker/mobile` (`packages/mobile`), is a `RikerPlugin`:

- `config`: the `mobile` section (`enabled`, `port`, `logins`,
  `keepAwake`), off by default.
- `connectors`: one, `mobile`. Its `start()` runs `Bun.serve` on
  `127.0.0.1:<port>`, and its status line says "2 phones, 1 connected" or
  what is wrong ("tailscale serve not set: riker install mobile").
- `guards`: the hold for `assistant via Phone`.
- `assistant`: one line for the system prompt. It says that a move that
  starts or ends work, asked from the phone, waits for the owner's tap.

It imports only `@riker/core`. `rikerPlugins()` in `tui/src/plugins.ts`
adds it, and `packages/core/test/boundaries.test.ts` gets its `ALLOWED`
line. Core gets the `devices` table, `core/holds.ts`, and the `mobile`
entry in `core/install.ts`. `docs/architecture.html` gets the package and
the table.

## Out of scope

- Board mode, task Canvases, project managers and the Inbox.
- Alerts while the page is closed (Web Push needs Apple's or Google's push
  service).
- Word-by-word streaming of the Assistant's answer.
- Riker as a daemon (below).
- Voice input beyond what the phone keyboard gives.

## Riker as a daemon

Riker runs only inside the TUI today. If the owner quits the TUI, the phone
loses Riker. The owner wants Riker to run as a daemon (a background process
that launchd keeps running), with the local TUI as one more client of it.

That change is a project of its own, and the phone does not wait for it.
The mobile plugin is a plugin of the engine, so it runs in the process that
runs the engine: the TUI today, the daemon later. When the daemon ships, the
phone works with the TUI closed, and the plugin does not change.

The API in this doc covers Home only. A TUI that is a client of the daemon
needs much more: the read model, the moves, and the embedded terminals. Its
own design decides whether it grows this API or uses another one.

## Decisions from the owner

1. The Mac is a laptop that sleeps when the lid closes. `mobile.keepAwake`
   defaults to `power`, and the docs say that a closed lid ends access.
2. The tailnet has one user. The setup has no ACL grant.
3. The first client is for Android. Alerts stay out of the first release.
   If they come later, Web Push on Android goes through Google's push
   service, and the owner decides then whether that is acceptable.
4. Riker becomes a daemon, with the local TUI as a client. That is separate
   work (above).

## Build steps

1. Spike: a Bun SSE server on `127.0.0.1` behind `tailscale serve`, opened
   in Chrome on the owner's Android phone. Make sure that the identity header
   arrives, that an SSE stream lives for 10 minutes, and that `bun build
   --compile` serves an HTML import.
2. Add the `@riker/mobile` package: config section, connector, `Bun.serve`,
   gates 1 and 2, status line, boundaries line.
3. Add the `devices` table, pairing (`riker mobile pair` with the QR code,
   the palette command), the cookie, `devices` and `revoke`.
4. Add `turns`, `say` with `clientId`, and the stream with its turns watch.
5. Move the hold store to `core/holds.ts`, and add the phone's guard and
   the `holds` endpoints.
6. Build the client: the turn list, the text box, the hold cards, the
   outbox, the IndexedDB cache, the reconnect, the manifest and the CSP.
7. Add `riker install mobile`, `mobile.keepAwake`, `docs/mobile.md` (the
   setup), `AGENTS.md` and `docs/architecture.html`.
8. Test each gate, `say` repeats and the stream with fake identity headers
   in `packages/mobile/test`. Then pair the owner's phone against
   `bun run demo` on a scratch `RIKER_HOME`.
