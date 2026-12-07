# GSM Telegram bots

One folder per bot, and one folder of code they share.

| Folder       | What it is                                                                                                                              | State                                                                                              |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `user-bot/`  | The bot for the shop's accounts: connect an account, read the balance, find and order services, follow orders, get results and notices. | Built. Needs the backend's bot routes (see `user-bot/README.md`, "What the backend must provide"). |
| `admin-bot/` | The bot for staff.                                                                                                                      | Not built. The folder holds a note only.                                                           |
| `shared/`    | The Telegram client, the two ways to receive updates, the logger, the limits and the reading of secrets. No bot-specific code.          | Built.                                                                                             |

Each bot has its own Telegram token and its own key to the backend. A bot is a separate program and a separate container;
they share source code, never credentials.

## Commands

Run from this folder (Bun 1.4):

```
bun install          # once
bun run check        # type check, lint, format check and tests
bun run test
```

## Rules for code in this repository

- No Telegram SDK and no HTTP framework: `shared/src/telegram/api.ts` is the only code that talks to Telegram. The only
  runtime dependency is `zod`.
- Everything that comes from outside (a Telegram update, button data, a backend answer, the environment) is parsed with a
  schema before it is used.
- A value that did not come from the program's own source enters a message only through the `html` template
  (`shared/src/telegram/html.ts`), which escapes it.
- Secrets come from the environment or from files (`NAME_FILE`), are never logged, and never appear in an error.
- A bot keeps no database. Who a person is and what they may do is asked of the backend on every action.
