# syntax=docker/dockerfile:1

# --- deps: lockfile-driven install, cached unless deps change ---
FROM oven/bun:1.5.0 AS deps
WORKDIR /app
COPY package.json bun.lock* bunfig.toml ./
COPY src/web/package.json src/web/bun.lock* ./src/web/
RUN bun install --frozen-lockfile && cd src/web && bun install --frozen-lockfile

# --- build: compile the Svelte SPA + bundle the server into one process ---
FROM deps AS build
WORKDIR /app
COPY . .
# Vite copies src/web/public/{icons,fonts} (vendored brand icons + self-hosted
# Manrope) into src/web/dist — no build-time network needed beyond `bun install`.
RUN cd src/web && bun run build
# --target bun inlines hono/zod into dist/index.js, so the runtime image needs
# no node_modules.
RUN bun build src/server/index.ts --outdir dist --target bun

# --- runtime: minimal, non-root, single port ---
FROM oven/bun:1.5.0-slim AS runtime
WORKDIR /app
RUN groupadd --system labby && useradd --system --gid labby labby
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/web/dist ./src/web/dist
# The initial dashboard is now seeded natively via SQLite migrations.
COPY package.json ./
USER labby
ENV LABBY_PORT=8080
EXPOSE 8080
# The slim image has no curl or wget. Docker only reports the status: it does
# not restart an unhealthy container by itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch(`http://127.0.0.1:${process.env.LABBY_PORT ?? 8080}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "run", "dist/index.js"]
