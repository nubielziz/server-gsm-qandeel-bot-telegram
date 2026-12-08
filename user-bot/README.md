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
| `/find words`              | Search the services: best match first, typing mistakes forgiven; a sentence in English or Arabic too.    |
| a voice note               | Search the services by voice, in English or Arabic (when voice search is on; see below).                 |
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

## Voice search

Off by default (`VOICE_SEARCH=true` turns it on). A person records a short voice note in English or Arabic, "I need to unlock an
iPhone 14 from T-Mobile", and gets the matching services as buttons, with the sentence the bot heard above them.

1. **Before anything is downloaded:** the note must be at most `VOICE_MAX_SECONDS` long (20), the chat must be connected
   to an account that may be used, no order form may be open, and the limits must allow it (per person a minute and a
   day, and for everybody together an hour: the ceiling of the bill).
2. **The recording** is downloaded from Telegram into memory, never to disk, and never more than 1 MB: the bytes are
   counted as they arrive, whatever Telegram said the size was.
3. **Speech to text** is one HTTPS call to OpenRouter (`POST /api/v1/audio/transcriptions`, model
   `microsoft/mai-transcribe-2.5` unless `VOICE_MODEL` names another). Sent: the recording, the model
   (and the language, only when `VOICE_LANGUAGE` fixes it to `en` or `ar`: by default the model hears which it is)
   and a fixed list of trade words (`src/voice/keyterms.ts`: brands, carriers, tools). Not sent: any Telegram id, name
   or account. With `VOICE_DATA_COLLECTION=deny` (the default) OpenRouter may only route to a provider that does not keep
   or train on what it is sent; if the model has no such provider the call is refused (a `404` in the log), and the
   owner chooses between `allow` and another model.
4. **The meaning** of the sentence is asked of a small language model, also through OpenRouter
   (`POST /api/v1/chat/completions`, `deepseek/deepseek-v4.1-flash` unless `VOICE_MEANING_MODEL` names another; `off`
   skips the step). Sent: the transcript, as a JSON value marked as data, beside a fixed instruction
   (`src/voice/interpreter.ts`). Asked back: at most three search phrases in English, in the words the catalog uses, the
   most exact first. "Hello, send me activation iCloud, I guess" becomes `hello bypass`, `icloud bypass`, `fmi off`; "my
   Samsung asks for the old Google account after a reset", said in Arabic or in English, becomes `samsung frp`. The step has four seconds
   (`VOICE_MEANING_TIMEOUT_MS`); without an answer the search goes on with the words of the sentence.
5. **The search** is the backend's (`GET .../services/search?q=&spoken=true&phrases=&ids=&limit=`): the phrases are
   searched by words, the candidates of the meaning index are read through the account's catalog, and the two lists are
   dealt into one; when both are empty, the sentence is reduced to its search words with plain code. It answers the
   services this account may buy, at its prices. A rerank model then puts them in order ("Search by meaning" below).
   `/find` uses the same route and the same steps with the typed words.

The answer shows both: `I heard: "…"` and, when the model named something, `Looking for: …`.

What was heard, and what the model made of it, are text from outside and are treated as nothing more than search queries:

- neither is ever read as a command, a button, an answer of an order form or a confirmation: saying "confirm" confirms
  nothing, and while an order form is open a voice note is not even downloaded;
- the model only rewrites a sentence into search words. It has no tools, sees no account and no catalog, and its answer
  is held to a strict shape before it is used (`cleanPhrases`: at most three phrases of letters, digits, spaces and
  `& + . -`), by the bot and again by the backend. A sentence spoken to trick it can at worst produce a list of the
  wrong services;
- both are shown escaped and are not written to the log (the log holds the length of the note, the time it took, how many
  phrases and how many services) or stored anywhere;
- a failure of the speech service is answered with "type /find instead" and does not count against the person; a failure
  of the language model, the embedding model or the rerank model is not noticed by the person at all: the search goes on
  without that step.

The first answer a person gets to a voice note or to a search that was read by a model, and `/help`, say that a voice
note is turned into text and that this text and the words typed after `/find` are read by outside AI services. The
shop's privacy page should say the same (OpenRouter and the providers of the models as processors of the recording and
of the search text).

## Search by meaning

A search by words fails where the catalog names a thing differently from the person (the removal of an iCloud lock is
sold as "Hello bypass" and "FMI OFF") and on every Arabic sentence, because the titles are English. So, when voice
search is on, the bot adds two more steps around the backend's search, both through OpenRouter and both optional
(`src/search/`):

- **The meaning index** (`SEARCH_EMBED_MODEL`, `google/gemini-embedding-2` at 768 numbers a name; `off` skips it). The
  bot reads the names of the services on offer from the backend (`GET /bot/v1/services/names`: ids, names and category
  names, no price, no account), asks the embedding model for one vector a name, and keeps the vectors in memory: a few
  megabytes, nothing on disk, no vector database (a comparison with every name takes about a millisecond). Twenty
  seconds after the start and then every `SEARCH_INDEX_REFRESH_MINUTES` (30) it reads the names again and pays only
  for names that are new or changed. A search asks for the vectors of the sentence and of the phrases (one call) and
  sends the ids of the nearest names, at most 60, with the search. They are candidates only: the backend answers a
  candidate when the account that asked may order it, at that account's price, and never otherwise.
- **The rerank model** (`SEARCH_RERANK_MODEL`, `mongodb/rerank-3-lite`; `off` skips it) is given the sentence and the
  titles of the up to forty rows the backend answered, and answers their order; the first ten are shown. Its answer is
  checked to be positions in the list that was sent: it can reorder rows and nothing else.

A text that holds a long number (eight digits or more: an IMEI, a serial, a phone number) is searched by words only and
is sent to no model.

When the language model read the sentence and found no service asked for ("what is the weather like"), no candidates
are sent: the nearest names to such a sentence would be noise.

`/find` uses the same steps (`SEARCH_TYPED=false` keeps them for voice notes). A few typed words in Latin letters are
not sent to the language model: they are searched by words and by meaning as they are. A sentence of four words or
more, or any text in other letters, is read by it first. Typed searches have limits of their own
(`LIMIT_SEARCH_PER_MINUTE` a person, `LIMIT_SEARCH_PER_HOUR_ALL` for everybody); past them, and for a person outside
the trial list, `/find` is the plain search by words.

Measured on the shop's 839 services on offer with 32 requests asked in English and in Arabic (first result exactly
right / right service among the first five):

| Search                                            | English    | Arabic     |
| ------------------------------------------------- | ---------- | ---------- |
| words only (the phrases of the first prompt)      | 78% / 97%  | 63% / 84%  |
| phrases + meaning index, no rerank model          | 78% / 97%  | 84% / 97%  |
| phrases + meaning index + `mongodb/rerank-3-lite` | 91% / 100% | 88% / 100% |

Other embedding models were clearly worse in Arabic (first result right, on the sentence alone: Gemini Embedding 2
78 to 84%, Cohere embed-5-fast and Voyage-4 about 72%, Qwen3-8B 59%, BGE-M3 50 to 69%, OpenAI small under 50%), and 768
numbers a name were as good as 3072. The Arabic speech step was tried on a recording of a person reading Modern
Standard Arabic; dialects are not measured.

Cost, measured for a sentence of fifteen words (seven seconds): speech $0.00022, the language model $0.00006, the
vector of the query $0.000004, the rerank of forty titles $0.00003: about $0.0003 a voice search (sixteen thousand for
five dollars) and $0.0001 a typed one. The vectors of the whole catalog cost under two cents, once after each start.
The speech model is billed by the length of the audio, the language model by a few hundred words a note (far
less than the speech); a 20 second cap and 600 notes an hour bound both. Set a spending
limit on the OpenRouter key itself as well: it is the one limit the bot cannot get around.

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
- **Voice notes** (when voice search is on) are size-capped, held in memory only, sent to one fixed HTTPS address, and
  what comes back, from the speech model and from the language model, is only ever a search query ("Voice search" above). The OpenRouter key is a secret of its own, read
  only when voice search is on, never logged, and never follows a redirect.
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

| Route                                                  | Purpose                                                                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /bot/v1/links`                                   | Claim a connect code for a Telegram user. `410 TOKEN_INVALID` for a bad code.                                                                                      |
| `DELETE /bot/v1/users/:telegramUserId/link`            | Disconnect.                                                                                                                                                        |
| `PUT /bot/v1/users/:telegramUserId/reachable`          | The person blocked or unblocked the bot.                                                                                                                           |
| `GET /bot/v1/users/:telegramUserId/account`            | The account, its wallet, and whether it may order here. `404 NOT_LINKED`.                                                                                          |
| `GET /bot/v1/users/:telegramUserId/categories`         | Service groups this account sees.                                                                                                                                  |
| `GET /bot/v1/users/:telegramUserId/services`           | Services at this account's prices (`categoryId`, `q`, `_start`, `_end`; total in `x-total-count`).                                                                 |
| `GET /bot/v1/users/:telegramUserId/services/search`    | At most ten services that match `q` (1 to 300 characters), best first; `spoken=true` for a transcript; `phrases` (up to three, joined by `\|`) are searched first. |
| `GET /bot/v1/users/:telegramUserId/services/:id`       | One service with its order form.                                                                                                                                   |
| `GET /bot/v1/users/:telegramUserId/orders`             | The account's orders (`q`, `_start`, `_end`).                                                                                                                      |
| `GET /bot/v1/users/:telegramUserId/orders/:id`         | One order with its result.                                                                                                                                         |
| `POST /bot/v1/users/:telegramUserId/orders/quote`      | What these answers would cost now; for a retail rank it also prepares the checkout. Nothing is charged.                                                            |
| `POST /bot/v1/users/:telegramUserId/orders`            | Place an order from the balance; `Idempotency-Key` required.                                                                                                       |
| `POST /bot/v1/users/:telegramUserId/orders/:id/cancel` | Cancel an order that is not sent yet.                                                                                                                              |
| `GET /bot/v1/notices`                                  | Notices waiting to be sent.                                                                                                                                        |
| `POST /bot/v1/notices/ack`                             | How far each stream of the feed has been dealt with.                                                                                                               |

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
src/voice/             speech to text and the meaning of a sentence, both through OpenRouter; the trade words
src/search/            the search flow: the meaning index of service names, the embedding and the rerank model
test/                  a fake Telegram and a fake backend; the fake backend checks signatures
```
