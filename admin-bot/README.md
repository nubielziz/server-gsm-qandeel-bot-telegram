# Admin bot

Not built yet. This folder is kept for the staff bot.

When it is built it gets, like the user bot: its own package here (added to `workspaces` in `../package.json`), its own
Telegram bot and token from BotFather, and its own service key and routes on the backend. It must not reuse the user bot's
token or key: the two bots serve different people with different rights.
