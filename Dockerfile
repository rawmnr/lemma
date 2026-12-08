FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build

WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json eslint.config.js ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN pnpm install --frozen-lockfile
COPY apps/server apps/server
COPY apps/web apps/web
COPY packages/contracts packages/contracts
COPY skills/document-author/SKILL.md skills/document-author/SKILL.md
RUN pnpm --filter @lemma/contracts build \
 && pnpm --filter @lemma/server build \
 && pnpm --filter @lemma/web build

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN pnpm install --prod --frozen-lockfile --filter @lemma/server...
COPY --from=build --chown=node:node /workspace/apps/server/dist apps/server/dist
COPY --from=build --chown=node:node /workspace/apps/server/migrations apps/server/migrations
COPY --from=build --chown=node:node /workspace/apps/web/dist apps/web/dist
COPY --from=build --chown=node:node /workspace/packages/contracts/dist packages/contracts/dist
COPY --from=build --chown=node:node /workspace/skills/document-author/SKILL.md skills/document-author/SKILL.md
RUN mkdir -p /var/lib/lemma/agent-runs \
 && chown node:node /var/lib/lemma/agent-runs \
 && chmod 0700 /var/lib/lemma/agent-runs

USER node
EXPOSE 3000
CMD ["node", "apps/server/dist/index.js"]
