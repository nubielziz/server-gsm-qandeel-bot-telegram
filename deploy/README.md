# Deploying the bots

The two bots run on the server of the backend, as a Compose project of their own (`gsm-bots`) on the backend stack's
network. They publish no port. `compose.prod.yaml` is the whole definition; `.env.example` lists its values.

## Before the first start

1. **Two bots at @BotFather** (`/newbot`, twice): one for customers, one for staff notices. Keep both tokens secret. For
   the customer bot note its username (without `@`).
2. **Two service keys**, one per bot, never the same value:
   `openssl rand -base64 48 | tr '+/' '-_' | tr -d '='`
3. **Backend** (`.env.production` of the backend, then restart `api` and `worker`):
   - `BOT_SERVICE_KEY` = the user bot's key
   - `TELEGRAM_USER_BOT_USERNAME` = the customer bot's username
   - `ADMIN_BOT_SERVICE_KEY` = the admin bot's key
4. **This folder on the server** (a checkout of this repository beside the backend's):

   ```sh
   cp deploy/.env.example deploy/.env        # set SHOP_ORIGIN; ADMIN_BOT_CHAT_IDS comes in step 6
   mkdir -m 700 deploy/secrets
   printf '%s' '<customer bot token>' > deploy/secrets/user_bot_token
   printf '%s' '<user bot key>'       > deploy/secrets/user_bot_service_key
   printf '%s' '<staff bot token>'    > deploy/secrets/admin_bot_token
   printf '%s' '<admin bot key>'      > deploy/secrets/admin_bot_service_key
   sudo chown 1000:1000 deploy/secrets/* && sudo chmod 0400 deploy/secrets/*
   ```

   Type the values in an editor rather than on a command line if the shell keeps a history. `deploy/.env` and
   `deploy/secrets/` are ignored by git.

5. **Start the user bot**: `docker compose -f deploy/compose.prod.yaml --env-file deploy/.env up -d --build user-bot`
6. **Find the staff chat ids, then start the admin bot for real.** The admin bot needs a chat id to start, and its `/id`
   command is how an id is found. So: set `ADMIN_BOT_CHAT_IDS=1` (no real chat has this id), start it
   (`... up -d --build admin-bot`), write `/id` in every chat that should get notices (press Start in a private chat; add
   the bot to a group), put the real numbers in `ADMIN_BOT_CHAT_IDS`, and run `... up -d admin-bot` again. Notices of the
   minutes in between are not sent to anyone.
   A number alone gets every kind of notice; `-100200300:amount_changed,-100200400:other` sends the amounts to one group
   and everything else to another (`admin-bot/README.md`, "Kinds per chat").

## Checking

```sh
docker compose -f deploy/compose.prod.yaml ps          # both "healthy"
docker compose -f deploy/compose.prod.yaml logs -f --tail 50 user-bot admin-bot
```

- User bot: open the shop, **Account → Telegram**, press **Connect Telegram**, press Start in Telegram, then `/menu` in the chat.
- Admin bot: `/status` in a configured chat says whether the backend answered at the last read.
- A `401` from the backend in a bot's log means the key of the bot and of the backend differ, or the clocks are more than a
  minute apart.

## Updating and going back

```sh
git pull --ff-only
docker tag gsm-user-bot:local gsm-user-bot:previous; docker tag gsm-admin-bot:local gsm-admin-bot:previous
docker compose -f deploy/compose.prod.yaml --env-file deploy/.env up -d --build
```

To go back: `docker tag gsm-user-bot:previous gsm-user-bot:local` (and the admin bot's), then `up -d` without `--build`.
The bots keep nothing on disk: a restart loses only the order forms people were filling in, and notices are kept by the
backend until a bot reports them delivered.

Deploy the backend release that has the bot routes **before** the bots, and the shop release with the Connect card after
the user bot runs. Only one copy of each bot may run with its token.

## Changing a secret

Write the new value to its file (and to the backend for a service key), then `up -d --force-recreate <bot>`; for a service
key restart the backend's `api` too. A token is replaced at @BotFather (`/revoke`), which stops the old one at once.
