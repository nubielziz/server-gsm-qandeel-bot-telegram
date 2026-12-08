# Admin bot

The staff notice bot. It sends one kind of thing to the chats named in its configuration: a short notice when an order is
placed, when an order is completed, when an order needs a person, and when an amount changes. Each chat gets every kind,
or only the kinds named for it (for example the amounts in one group and the orders in another). English only.

It is a notice bot and nothing else. It links no staff account, shows no menu of shop data, takes no order, ticket,
account or service action, and sends no write request to the backend except "I have dealt with the feed up to here".

## What it sends

A notice is a bold title, a few lines, and the time. The backend writes the title and the lines; the bot adds the icon
and the time, escapes everything, and adds a link to the console when one is allowed.

```
🆕 New order #1042                     ✅ Order #1042 completed
Service: iPhone 15 unlock              Service: iPhone 15 unlock
Account: Zain Mobile Hub               Account: Zain Mobile Hub
Amount: 12.00 USD                      Amount: 12.00 USD
Source: shop                           🕒 2026-12-08 10:41 UTC
🕒 2026-12-08 09:58 UTC
[ Open in the console ]

⚠️ Order #1043 needs attention         💰 Balance adjusted: Zain Mobile Hub
Service: Samsung FRP                   By: Sara (staff)
Account: Zain Mobile Hub               Reason: Manual credit: bank transfer
Reason: supplier timeout               Old: 10.00 USD
🕒 2026-12-08 10:02 UTC                New: 60.00 USD
                                       🕒 2026-12-08 10:05 UTC
```

| Kind              | Icon | When                                                                                                                                  |
| ----------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `order_new`       | 🆕   | An order was placed: its number, service, account, amount and where it came from.                                                     |
| `order_completed` | ✅   | An order was completed.                                                                                                               |
| `order_attention` | ⚠️   | An order waits for a person: manual queue, failed or timed out at the supplier, held, rejected by the supplier. The reason is a line. |
| `amount_changed`  | 💰   | A balance changed outside an order: a top-up credited, a refund, a staff adjustment, with who did it and the old and new amount.      |
| any other         | 🔔   | A kind a newer backend adds is shown as it is, with a plain icon.                                                                     |

## Commands

| Command           | Where                 | Answer                                                                                                      |
| ----------------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `/start`, `/help` | a configured chat     | What the bot is and which kinds that chat gets.                                                             |
| `/status`         | a configured chat     | Which kinds that chat gets, when the last notice was sent, whether the backend answered last. No shop data. |
| `/id`             | any chat              | The id of that chat, at most once a minute per chat. This is how a chat id is found.                        |
| anything          | a chat not configured | "This bot is private." at most once a day per chat (in a group only after a command). Nothing else.         |
| anything else     | a configured chat     | No answer. The bot never repeats what was written to it.                                                    |

## Set it up

1. In Telegram, ask **@BotFather** for a new bot (`/newbot`). Keep the token secret. This is a bot of its own: not the user
   bot and not the alerts bot (the program refuses their tokens when it can see them).
2. Open the chat that should get the notices. A person presses **Start** in the bot's private chat; for a staff group, add
   the bot as a member. Write `/id` there and copy the number (a group's id is negative).
3. Put the numbers in `NOTIFY_CHAT_IDS`, separated by commas (1 to 20 chats). To give a chat only some kinds, see
   "Kinds per chat" below.
4. Make a service key and give the same value to the backend for the key id `admin-bot`, and to the bot as
   `BOT_SERVICE_KEY`: `openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`. It must not be the user bot's key.
5. Copy `.env.example` to `.env`, fill the four required values (`TELEGRAM_BOT_TOKEN`, `NOTIFY_CHAT_IDS`,
   `BACKEND_ORIGIN`, `BOT_SERVICE_KEY`), then from `bots-telegram/`: `bun install && bun admin-bot/src/main.ts`, or build
   the image: `docker build -f admin-bot/Dockerfile -t gsm-admin-bot .` (`compose.example.yaml` shows how it runs).

Optional: `NOTICE_KINDS` (which kinds are sent), `CONSOLE_ORIGIN` (turns on the "Open in the console" link),
`SEND_INTERVAL_SECONDS`, `PROTECT_CONTENT`. Every value is explained in `.env.example`.

### Kinds per chat

A chat id alone gets every kind. A chat id followed by `:` and kinds joined by `+` gets those kinds only. The word `other`
in such a list stands for every kind that no chat names, among them a kind a newer backend adds.

| `NOTIFY_CHAT_IDS`                                       | Who gets what                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `-100200300`                                            | One group, every kind.                                                                |
| `-100200300:amount_changed,-100200400:other`            | The amounts in the first group; the orders and anything added later in the second.    |
| `-100200300:amount_changed+order_attention,-100200400`  | The amounts and the orders that need a person in the first; everything in the second. |
| `-100200300:order_attention,5550001234:order_new+other` | A kind may be named by two chats; `other` then covers only what nobody names.         |

- A kind that no chat gets is acknowledged to the backend without being sent; the bot says so in one line of its log at
  the start.
- `NOTICE_KINDS` is the switch above all chats: a kind it leaves off goes to no chat, whatever a chat lists.
- The program refuses to start when a chat could never get a notice (every kind of its list is off or named elsewhere),
  and when a kind is misspelled. The message names the variable, never a chat id.
- `/help` and `/status` in a chat name the kinds that chat gets.

Only one copy of the bot may run with one token in polling mode. When a group is turned into a supergroup Telegram gives
it a new id: write `/id` in it again and update `NOTIFY_CHAT_IDS`.

## Volume

- **One message per chat every 3 seconds at most** (`SEND_INTERVAL_SECONDS`). Telegram allows a bot about 20 messages a
  minute in a group.
- **Notices that wait are packed into one message**, oldest first, as many whole notices as fit in 3,500 characters. A
  notice is never cut in the middle. One notice that is longer than a message by itself is cut at the end with "…".
- A message of one notice has its link as a button; a message of several has each link in the text of its own notice.
- **When Telegram says to slow down** (429), that chat waits as long as Telegram asked; the other chats go on. Nothing is
  given up for this reason.
- **A switched-off kind** (`NOTICE_KINDS`) is acknowledged to the backend without being sent. With `NOTICE_KINDS` unset,
  every kind is sent, also one the bot does not know; with a list, only the listed kinds are sent.
- **A chat is written to only for its own kinds.** A notice of another chat's kind costs it no message and no wait.

### When a notice counts as dealt with

The bot tells the backend how far each stream of the feed is done only when **every** configured chat that gets the
notice's kind has it or was given up for it:

- A chat that **blocked the bot, removed it, or does not exist** is given up at once and left alone for 5 minutes (a
  message in that chat ends the pause). The other chats are served as usual. One line is logged per chat per hour, with
  the chat's tag, not its id.
- A chat that fails **for a passing reason** (Telegram unreachable, a 5xx) holds the stream: the message is tried 5 times
  with a growing wait (6 s, 12 s, 24 s, 48 s at the default pace), then given up with an error in the log.
- A message **Telegram will never accept** is sent again one notice at a time, so only the notice at fault is lost.
- A notice **the bot cannot read** (a broken shape) is passed over and logged with its stream and position.

The bot keeps its place in memory only. After a restart it reads the feed from what the backend holds as acknowledged, so
a notice that one chat already had, while another chat was still behind, can arrive there a second time. Never the other
way: a notice is not acknowledged before every chat was served.

## Security

- **Recipients come from the configuration only.** The bot writes notices to the chats of `NOTIFY_CHAT_IDS` and to no
  other chat, whoever writes to it. There is no way to subscribe from inside Telegram, and none to change which kinds a
  chat gets. A chat that is unreachable loses its own kinds: they are never sent to another chat in its place.
- **A stranger learns nothing.** In a chat that is not configured the bot says one fixed sentence a day and answers
  `/id`; it never repeats input and never calls the backend for a message.
- **The bot cannot change anything in the shop.** It makes two requests and no other: read the notice feed, report its
  place. The backend should give the key id `admin-bot` these two routes only.
- **Requests to the backend are signed** (HMAC-SHA256 over the time, a one-time nonce, the method, the path with its
  query and the body; `shared/src/signing.ts`, the same scheme as the user bot with its own key). Redirects are refused,
  every request has a timeout, and the origin must be https unless `BACKEND_ALLOW_HTTP=true` (a private network).
- **Own credentials.** The token must differ from `USER_BOT_TELEGRAM_TOKEN` and `ALERTS_TELEGRAM_BOT_TOKEN`; the key must
  differ from `USER_BOT_SERVICE_KEY`; the key id `user-bot` is refused. Secrets come from the environment or from files
  (`NAME_FILE`) and never appear in a log or an error.
- **Everything from outside is checked**: the feed and every Telegram update are parsed with a schema before use.
- **Output is escaped.** A title or a line cannot add markup or a link to a message. A link is made only from a plain
  path (`/orders?order=1042`) joined to `CONSOLE_ORIGIN`, which must be https; a full address, `//host`, a backslash or
  a space in the path means no link (`src/bot/links.ts`).
- **Notices are protected messages** by default (`PROTECT_CONTENT=true`): Telegram stops forwarding and saving them.
- **Logs** hold no text of a notice, no amount, no account name and no chat id (a salted hash stands in for the chat).
- **No inbound port in polling mode** (the default). In webhook mode the request must carry Telegram's secret header,
  compared in constant time; the body is size-limited and schema-checked.
- **The container** runs as an unprivileged user and needs no writable disk (`compose.example.yaml`).

What the bot cannot protect against: whoever is a member of a configured group reads its notices, and a protected message
can still be photographed. Keep the staff group's membership tight, and give the amounts a chat of their own (a private
chat, or a small group named with `:amount_changed`) when not everybody who sees the orders should see the money.

## What the backend must provide

Two routes under the key id `admin-bot` (shapes: `src/backend/schemas.ts`; errors are problem+json with a `code`). Every
request carries `X-Bot-Signature`, checked exactly as for the user bot: refuse a time more than 60 seconds off and a
nonce already seen.

### `GET /bot/admin/v1/notices?limit=100`

The notices not yet acknowledged, oldest first within each stream, at most `limit` (1 to 200).

```json
{
  "notices": [
    {
      "stream": "orders",
      "position": 5121,
      "kind": "order_new",
      "occurredAt": "2026-12-08T09:58:12.000Z",
      "title": "New order #1042",
      "lines": ["Service: iPhone 15 unlock", "Account: Zain Mobile Hub", "Amount: 12.00 USD", "Source: shop"],
      "link": "/orders?order=1042"
    }
  ]
}
```

| Field        | Rule                                                                                                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream`     | A label of the backend's choice, `[a-z_]{1,32}` (for example `orders`, `money`). At most 32 streams.                                                    |
| `position`   | A whole number above 0 that grows inside its stream. The same notice keeps its position when it is read again.                                          |
| `kind`       | `order_new`, `order_completed`, `order_attention`, `amount_changed`. A new kind may be added later (lower-case letters, digits, `_`); the bot shows it. |
| `occurredAt` | ISO 8601 time of the event.                                                                                                                             |
| `title`      | Plain text, one line, 1 to 200 characters.                                                                                                              |
| `lines`      | Plain text, at most 12 lines of at most 300 characters. No markup: the bot escapes everything.                                                          |
| `link`       | A path of the console starting with `/` (letters, digits and `- . _ ~ / ? = & % #`), or `null`.                                                         |

The bot cuts what is longer than these limits; it does not refuse it.

### `POST /bot/admin/v1/notices/ack`

```json
{ "positions": { "orders": 5121, "money": 88 } }
```

Each stream named is done up to and including that position; answer `204`. The bot never reports a position it was not
offered and never moves a stream back; a repeated report must be accepted. The feed is at-least-once: the backend keeps a
notice until it is acknowledged, and the acknowledged position per stream lives in the backend (the bot has no disk).

### Where each kind comes from

The backend already records every one of these events; the feed is a read of them. References are files of
`backend/docs/contract/`.

| Kind              | Source in the backend                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `order_new`       | The `created` row of `order_events` (table `orders`; `endpoints/orders.md`). `Source` is `orders.source`: dhru, v1, portal, store or admin (`RULES.md`, orders, rule 13).                                                                                                                                                                                                                                                                   |
| `order_completed` | The `completed` row of `order_events`; the same change emits the outbox event `order.status_changed` (`RULES.md`, orders, rule 6).                                                                                                                                                                                                                                                                                                          |
| `order_attention` | An order entering a staff queue as `RULES.md` (orders, rule 2) derives them: `manual` (status pending, `dispatch_state` manual), `needs_attention` (supplier error or timeout, rule 7), `review` (held by risk), and the `rejected` row of `order_events` when the supplier rejected. The reason line is `reviewReason` (rule 3), stored in the `review` event's `data.reason`.                                                             |
| `amount_changed`  | `ledger_transactions` on a wallet account (`endpoints/money.md`): kind `deposit` (a payment approved), a refund (`/admin/refunds`, or the order refund of `RULES.md` orders rule 5), and kind `adjustment` (`POST /admin/clients/:id/wallet/adjust` and the customers' one). "By" is the transaction's `createdBy`; old and new come from the entry's `balanceAfter`. Order holds and releases are not notices: the order kinds cover them. |

The staff inbox (`GET /admin/inbox`, `endpoints/platform.md`) is a possible single source when it already carries these
events; a stream per source table (`orders`, `money`) keeps the positions simple.

## Layout

```
src/main.ts            start, shutdown
src/config.ts          the environment, checked
src/backend/           the signed client and the schema of the feed
src/notices.ts         the feed: reading, pacing, packing, giving up, acknowledging
src/bot/bot.ts         what happens on an incoming message
src/bot/screens.ts     every text: a notice, a packed message, help, status
src/bot/links.ts       which link of a notice may be shown
test/                  a fake Telegram, a fake backend that checks signatures, and a clock the tests move
```
