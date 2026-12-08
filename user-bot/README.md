# User bot

The Telegram bot for the shop's accounts. English only, like the shop.

## What a person can do

| Command                    | What it does                                                                                             |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/start`                   | Opens the menu. Opened from the shop's **Connect Telegram** button, it connects the chat to the account. |
| `/menu`                    | The main menu with the balance.                                                                          |
| `/order`                   | Browse the service groups and place an order from the balance.                                           |
| `/orders`                  | The latest orders; press one to see its status and result.                                               |
| `/balance`                 | Available balance, amount on hold, credit limit.                                                         |
| `/find words`              | Search the services by name.                                                                             |
| `/cancel`                  | Leave the order form in progress.                                                                        |
| `/help`                    | The list of commands.                                                                                    |
| `/unlink`                  | Disconnect the chat from the account (asks first).                                                       |
| an IMEI or an order number | Finds that order.                                                                                        |

The bot also sends, without being asked: the result of an order when it is completed or rejected, and the notices of the
account's inbox (price changes, announcements, low balance…).

Ordering is always on, for every account: there is no switch to turn on.

- **A merchant rank** orders from its wallet at its own prices, with the same engine as the shop's account area. Several
  IMEIs, one a line, become one order each.
- **A retail rank** orders through the shop's checkout engine and pays from its store balance: the total includes tax, the
  summary writes out what the buyer accepts (terms, privacy, immediate start) with the legal pages one press away, and
  pressing Confirm is recorded as that acceptance. One order at a time. The human check of the web checkout is not asked
  for: the request comes from the signed bot for a connected account, and the limits per person apply.

When the shop has switched the store balance off, a retail account gets its balance and notices here and links to the shop.

## How an order is kept safe

1. The person picks a service; the bot asks each field of its form and checks it (an IMEI must have 15 digits and a right
   check digit). Several IMEIs, one a line, become one order each.
2. The bot asks the backend for a **quote** of exactly these answers and shows a summary: the service, the answers, the
   total as the backend priced it (with tax where it applies) and the balance. The bot never prices an order itself. When
   the balance does not cover the total, the summary has no Confirm button.
3. Only the **Confirm** button of that summary places the order. The request carries an idempotency key made from the
   person's id and a random value created for that one summary.
4. A second press, a retry after a lost answer and a redelivered update all send the same key; the backend answers them
   with the first result. An order is never placed or charged twice.
5. If the price changed since the person saw it, nothing is charged: the bot shows the new total and asks again (with a new
   key).
6. The price, the balance check, the hold, the risk screening and every validation are the backend's. The bot only fills
   the form.

## Security

- **Private chats only.** Nothing is answered in a group or a channel, to another bot, or in a chat that is not the
  sender's own.
- **The bot holds no account data and no session.** Every action is one signed request to the backend that names the
  Telegram user id; the backend maps it to the connected account or refuses. Disconnecting or suspending an account takes
  effect on the next message.
- **Connecting** is started from the signed-in shop: the shop gives a one-time link (ten minutes, single use). The bot
  refuses codes of the wrong shape without asking the backend and allows five attempts an hour per person. The bot never
  asks for a password or an emailed code.
- **Requests to the backend are signed**, not carrying a password: HMAC-SHA256 over the time, a one-time nonce, the
  method, the path with its query and the body (`src/backend/signing.ts`). The backend refuses a time more than 60 seconds
  off and a nonce it has seen, so a recorded request cannot be replayed or changed.
- **Button data is untrusted.** It is parsed into a closed set of actions with checked numbers
  (`src/bot/callbacks.ts`); it never carries a price or an account. A button of an older or expired form does nothing.
- **Limits per person:** a burst and a steady rate for messages and taps, orders per hour, connect attempts per hour;
  one person's updates run one at a time.
- **Output is escaped.** Service names, results and reasons cannot add markup or links to a message. A link of a notice is
  used only when it is a plain path of the shop.
- **Logs** hold no message text, no result, no token and no Telegram id (a salted hash stands in for the person).
- **No inbound port in polling mode** (the default): the bot only makes outgoing calls. In webhook mode the request must
  carry Telegram's secret header, compared in constant time; the body is size-limited and schema-checked.
- **The container** runs as an unprivileged user and needs no writable disk (`compose.example.yaml`).

What the bot cannot protect against: someone who controls the person's Telegram account controls the chat. For that case
the person disconnects the chat from the shop (Account → Telegram), and staff can do the same from the console.

## Run it

1. In Telegram, ask **@BotFather** for a new bot (`/newbot`). Keep the token secret. This is a new bot: do not use the
   alerts bot.
2. Make a service key and give the same value to the backend (`BOT_SERVICE_KEY`) and to the bot:
   `openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`
3. Copy `.env.example` to `.env`, fill the four required values, then from `bots-telegram/`:
   `bun install && bun user-bot/src/main.ts` (or build the image: `docker build -f user-bot/Dockerfile -t gsm-user-bot .`).

Only one copy of the bot may run with one token in polling mode.

## What the backend must provide

The bot calls these routes and nothing else (shapes: `src/backend/schemas.ts`; errors are problem+json with a `code`).
Every request carries `X-Bot-Signature`.

| Route                                                  | Purpose                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `POST /bot/v1/links`                                   | Claim a connect code for a Telegram user. `410 TOKEN_INVALID` for a bad code.                           |
| `DELETE /bot/v1/users/:telegramUserId/link`            | Disconnect.                                                                                             |
| `PUT /bot/v1/users/:telegramUserId/reachable`          | The person blocked or unblocked the bot.                                                                |
| `GET /bot/v1/users/:telegramUserId/account`            | The account, its wallet, and whether it may order here. `404 NOT_LINKED`.                               |
| `GET /bot/v1/users/:telegramUserId/categories`         | Service groups this account sees.                                                                       |
| `GET /bot/v1/users/:telegramUserId/services`           | Services at this account's prices (`categoryId`, `q`, `_start`, `_end`; total in `x-total-count`).      |
| `GET /bot/v1/users/:telegramUserId/services/:id`       | One service with its order form.                                                                        |
| `GET /bot/v1/users/:telegramUserId/orders`             | The account's orders (`q`, `_start`, `_end`).                                                           |
| `GET /bot/v1/users/:telegramUserId/orders/:id`         | One order with its result.                                                                              |
| `POST /bot/v1/users/:telegramUserId/orders/quote`      | What these answers would cost now; for a retail rank it also prepares the checkout. Nothing is charged. |
| `POST /bot/v1/users/:telegramUserId/orders`            | Place an order from the balance; `Idempotency-Key` required.                                            |
| `POST /bot/v1/users/:telegramUserId/orders/:id/cancel` | Cancel an order that is not sent yet.                                                                   |
| `GET /bot/v1/notices`                                  | Notices waiting to be sent.                                                                             |
| `POST /bot/v1/notices/ack`                             | How far each stream of the feed has been dealt with.                                                    |

The shop also needs the page `SHOP_CONNECT_PATH` names (default `/en/account/telegram`, Account → Telegram): a **Connect
Telegram** button that asks the API for a one-time link (`https://t.me/<bot>?start=<code>`) and opens it.

## Layout

```
src/main.ts            start, shutdown
src/config.ts          the environment, checked
src/backend/           the signed client and the schemas of its answers
src/bot/bot.ts         what happens on a message or a button
src/bot/screens.ts     every text and keyboard
src/bot/fields.ts      checks of typed answers (IMEI…)
src/bot/callbacks.ts   button data, encoded and decoded
src/bot/state.ts       the order form in progress (memory, 15 minutes)
src/notices.ts         the notice feed
test/                  a fake Telegram and a fake backend; the fake backend checks signatures
```
