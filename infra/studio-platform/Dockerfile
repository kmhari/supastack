# syntax=docker/dockerfile:1.7
# supastack/studio-platform — domain-agnostic Supabase Studio image, IS_PLATFORM=true.
#
# Derived from the upstream apps/studio/Dockerfile (vanilla supabase monorepo).
# Pins that MUST track upstream, because the monorepo pins them too:
#   pnpm  — root package.json `packageManager` + `engines.pnpm`; pnpm manages its
#           own version by default, so a mismatch fails the install outright.
#   turbo — `pnpm dlx turbo@<v> prune`, kept equal to upstream's Dockerfile.
#
# Two deliberate changes from upstream:
#   1. The four platform NEXT_PUBLIC_* vars are baked at build time with a
#      PLACEHOLDER host (apex-placeholder.supastack.invalid). Studio is TanStack
#      Start (Vite + Nitro) since upstream dropped Next.js (2026-11); its
#      vite.config.ts still string-inlines every NEXT_PUBLIC_* into the bundles
#      via `define` — they cannot be read at runtime — so a placeholder is the
#      only way to keep one image domain-agnostic.
#   2. A custom entrypoint rewrites the placeholder to the real runtime
#      SUPASTACK_APEX across /app before starting the Nitro server.
#
# BUILD — canonical source is the supastack fork of the supabase monorepo:
#   repo:   https://github.com/kmhari/supabase
#   branch: supastack-studio   (upstream + supastack patches, e.g. email-only sign-in)
#
#   git clone --depth 1 -b supastack-studio https://github.com/kmhari/supabase /tmp/supabase-src
#   docker build /tmp/supabase-src \
#     -f infra/studio-platform/Dockerfile \
#     -t supastack/studio-platform:$(git -C /tmp/supabase-src rev-parse --short HEAD)
#
# (Context = the monorepo checkout, NOT this repo. The VM's /opt/supabase-vanilla is
# a checkout of that same branch and works as a context too.)
#
# The sibling Dockerfile.dockerignore (BuildKit per-Dockerfile ignore) extends the
# upstream ignore set with `**/.env` — a fresh clone is clean, but lived-in checkouts
# (the VM's carries apps/studio/.env with real secrets + NEXT_PUBLIC_SITE_URL) must
# never feed a publishable image. Keep the guard regardless of context.
#
# RUN:
#   docker run -e SUPASTACK_APEX=<apex> -p 3000:3000 supastack/studio-platform:<tag>

FROM node:26-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update -qq && \
  apt-get install -y --no-install-recommends \
  git \
  python3 \
  ca-certificates \
  build-essential && \
  rm -rf /var/lib/apt/lists/* && \
  update-ca-certificates

RUN npm install -g pnpm@12.21.0

WORKDIR /app

# Prune to the studio workspace (same as upstream)
FROM base AS turbo
COPY . .
RUN pnpm dlx turbo@2.11.10 prune studio --docker

FROM base AS deps
COPY --from=turbo /app/out/json ./
COPY --from=turbo /app/out/pnpm-lock.yaml ./
COPY ./patches/ ./patches
RUN pnpm install --frozen-lockfile

# Compile TanStack Start (Vite + Nitro) with the placeholder apex baked in.
FROM deps AS builder
COPY --from=turbo /app/out/full ./

ARG APEX_PLACEHOLDER=apex-placeholder.supastack.invalid
# csp.ts and the router do `new URL(...)` on these — they MUST be absolute URLs,
# which is exactly why a relative base cannot work and substitution is required.
# NEXT_PUBLIC_BASE_PATH sets both Vite `base` and the router basepath.
ENV NEXT_PUBLIC_IS_PLATFORM=true
ENV NEXT_PUBLIC_API_URL=https://api.${APEX_PLACEHOLDER}
ENV NEXT_PUBLIC_GOTRUE_URL=https://${APEX_PLACEHOLDER}/auth/v1
ENV NEXT_PUBLIC_BASE_PATH=/dashboard
# Feature flags: Studio's ConfigCat client fetches one static config from this
# URL, which our api serves (apps/api/src/routes/studio-flags.ts). Without it the
# flag store is empty and every flag reads false. csp.ts already allows the
# NEXT_PUBLIC_API_URL origin in connect-src.
ENV NEXT_PUBLIC_CONFIGCAT_PROXY_URL=https://api.${APEX_PLACEHOLDER}/configcat

RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter studio run build

# Assemble the runtime tree at /srv, as upstream does: Nitro's node-server output
# is self-contained (`.output/server` bundles the traced dependencies,
# `.output/public` the client assets), so no node_modules install is needed.
# Unlike upstream we ship NO `.env` — the dockerignore drops it from the context
# (it carries upstream's hCaptcha site key and Cloud URLs) — so our server.js
# (below) never loads one; package.json is copied so it runs as ESM.
RUN mkdir -p /srv/apps/studio && \
  cp -a apps/studio/.output /srv/apps/studio/.output && \
  cp apps/studio/package.json /srv/apps/studio/

# Final image: Nitro server + client assets + substitution entrypoint
FROM base AS production
COPY --from=builder /srv ./

# Vite writes every asset URL under NEXT_PUBLIC_BASE_PATH, but Nitro's
# node-server serves `.output/public` from the ROOT. Upstream closes that gap at
# Vercel's edge (scripts/vercel-spa-routes.ts rewrites `<base>/<static entry>` to
# the root); nothing does it for a plain Node server, so every CSS/JS request
# 404s and the dashboard renders unstyled. Same rule here, in front of Nitro:
# a top-level file matches exactly, a top-level directory only with a path
# under it — so a page that shares a directory's name still reaches the router.
COPY <<'EOF' /app/apps/studio/server.js
import { readdirSync } from 'node:fs'
import { Server } from 'node:http'

const BASE = '/dashboard'
const entries = new Map(
  readdirSync(new URL('./.output/public', import.meta.url), { withFileTypes: true }).map((e) => [
    e.name,
    e.isDirectory(),
  ])
)
const emit = Server.prototype.emit
Server.prototype.emit = function (type, req, ...rest) {
  if (type === 'request' && req.url.startsWith(`${BASE}/`)) {
    const path = req.url.slice(BASE.length)
    const [, name, under] = path.match(/^\/([^/?]+)(\/[^?])?/) ?? []
    if (entries.get(name) === Boolean(under)) req.url = path
  }
  return emit.call(this, type, req, ...rest)
}

await import('./.output/server/index.mjs')
EOF

COPY <<'EOF' /usr/local/bin/studio-platform-entrypoint.sh
#!/bin/sh
# Rewrite the build-time placeholder apex to the runtime SUPASTACK_APEX, once per
# container. NEXT_PUBLIC_* defines are literal strings in the bundles, so a plain
# textual substitution is sufficient (the token's dots/hyphens survive URL-encoding,
# so encoded occurrences are caught too).
set -eu
: "${SUPASTACK_APEX:?SUPASTACK_APEX is required (runtime apex for URL substitution)}"
PLACEHOLDER="apex-placeholder.supastack.invalid"
MARKER=/app/.apex-substituted

if [ -f "$MARKER" ]; then
  baked="$(cat "$MARKER")"
  if [ "$baked" != "$SUPASTACK_APEX" ]; then
    echo "FATAL: this container was substituted for '$baked' but SUPASTACK_APEX is now '$SUPASTACK_APEX'." >&2
    echo "Recreate the container (docker compose up -d --force-recreate studio) to re-substitute from the pristine image." >&2
    exit 1
  fi
else
  echo "studio-platform: substituting $PLACEHOLDER -> $SUPASTACK_APEX"
  grep -rl --binary-files=without-match "$PLACEHOLDER" /app | while read -r f; do
    sed -i "s/$PLACEHOLDER/$SUPASTACK_APEX/g" "$f"
  done
  # The substitution changes file lengths, and Nitro sends Content-Length from the
  # sizes it recorded at build: a stale size cuts the file short in the browser
  # and the page never hydrates. Re-read every size from disk.
  node -e '
    const fs = require("fs"), dir = "/app/apps/studio/.output/server/", f = dir + "index.mjs"
    let n = 0
    const out = fs.readFileSync(f, "utf8").replace(
      /("size":\s*)\d+(,\s*"path":\s*"(\.\.\/public\/[^"]+)")/g,
      (_, a, b, rel) => (n++, a + fs.statSync(dir + rel).size + b))
    if (!n) throw new Error("no asset sizes found in " + f)
    fs.writeFileSync(f, out)
  '
  printf '%s' "$SUPASTACK_APEX" > "$MARKER"
  if grep -rq --binary-files=without-match "$PLACEHOLDER" /app; then
    echo "FATAL: placeholder still present after substitution" >&2
    exit 1
  fi
  echo "studio-platform: substitution complete"
fi

# Belt-and-braces: correct values for any genuine runtime process.env read.
export NEXT_PUBLIC_API_URL="https://api.${SUPASTACK_APEX}"
export NEXT_PUBLIC_GOTRUE_URL="https://${SUPASTACK_APEX}/auth/v1"
export NEXT_PUBLIC_CONFIGCAT_PROXY_URL="https://api.${SUPASTACK_APEX}/configcat"
export NEXT_PUBLIC_IS_PLATFORM=true
export NEXT_PUBLIC_BASE_PATH=/dashboard

exec node apps/studio/server.js
EOF
RUN chmod +x /usr/local/bin/studio-platform-entrypoint.sh

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
EXPOSE 3000
# NOT upstream's /api/platform/profile: local stub routes answer 404
# "Endpoint not supported on hosted" in IS_PLATFORM=true builds. get-utc-time is a
# plain route that stays enabled, shifted under the baked basePath.
HEALTHCHECK --interval=5s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:3000/dashboard/api/get-utc-time').then((r) => {if (r.status !== 200) throw new Error(r.status)})"
ENTRYPOINT ["studio-platform-entrypoint.sh"]
