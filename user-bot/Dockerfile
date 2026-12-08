# Production image of the user bot. Build from the bots-telegram folder (the bot uses shared/):
#   docker build -f user-bot/Dockerfile -t gsm-user-bot:<tag> .

ARG BUN_IMAGE=oven/bun:1.4.4-slim

# Stage 1: production dependencies only. Lifecycle scripts stay off: nothing in `dependencies` needs one.
FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY shared/package.json shared/
COPY user-bot/package.json user-bot/
RUN bun install --frozen-lockfile --production --ignore-scripts

# Stage 2: the files the runtime reads, and nothing else.
FROM ${BUN_IMAGE} AS tree
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
# Bun links each workspace's dependencies inside the workspace's own folder.
COPY --from=deps /app/shared/node_modules ./shared/node_modules
COPY --from=deps /app/user-bot/node_modules ./user-bot/node_modules
COPY package.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY shared/src ./shared/src
COPY user-bot/package.json user-bot/tsconfig.json ./user-bot/
COPY user-bot/src ./user-bot/src

# Stage 3 (thrown away): proves the program loads with production dependencies only, as the user the runtime runs as: a
# source file that user cannot read (a checkout written with a strict umask) fails the build here instead of at start.
# The configuration is not read at import, and main.ts is only read, not run.
FROM tree AS verify
ENV NODE_ENV=production
USER bun
RUN cd user-bot && bun -e "await import('./src/bot/bot.ts'); await import('./src/notices.ts'); await import('./src/config.ts'); await Bun.file('./src/main.ts').text()" && echo ok > /tmp/verified

# Stage 4: the runtime. An unprivileged user, no shell tools needed, nothing written to disk.
FROM tree AS runtime
ENV NODE_ENV=production \
    HTTP_HOST=0.0.0.0 \
    HTTP_PORT=8081
COPY --from=verify /tmp/verified /tmp/verified
USER bun
WORKDIR /app/user-bot
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.HTTP_PORT ?? 8081) + '/healthz'); process.exit(r.ok ? 0 : 1)"
CMD ["bun", "src/main.ts"]
