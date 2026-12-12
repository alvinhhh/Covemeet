FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/
COPY apps/phone/package.json ./apps/phone/
COPY apps/web/package.json ./apps/web/
COPY packages/mail/package.json ./packages/mail/
COPY packages/recording/package.json ./packages/recording/
RUN npm ci
COPY apps/ ./apps/
COPY packages/ ./packages/
RUN npm run build && npm prune --omit=dev

# Install just the server workspaces. Browser and native test dependencies
# have no role in a deployed API container.
FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json ./apps/api/
COPY packages/mail/package.json ./packages/mail/
COPY packages/recording/package.json ./packages/recording/
RUN npm ci --omit=dev --ignore-scripts -w apps/api -w packages/mail -w packages/recording

FROM node:24.24.0-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS runtime-base
ENV NODE_ENV=production PORT=4100 HOST=0.0.0.0
WORKDIR /app
# The API, health checks and offline backup utility run Node directly.
RUN mkdir -p /recordings/raw /recordings/encrypted && chown -R node:node /recordings && chmod 700 /recordings /recordings/raw /recordings/encrypted \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22 \
       /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
       /usr/local/bin/docker-entrypoint.sh \
    && apk add --no-cache alpine-baselayout-data ca-certificates-bundle \
    && apk del --no-network --no-scripts busybox apk-tools alpine-baselayout
COPY --from=production-deps /app ./
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages/mail/dist ./packages/mail/dist
COPY --from=build /app/packages/recording/dist ./packages/recording/dist
USER node
EXPOSE 4100
ENTRYPOINT []
CMD ["node", "apps/api/dist/index.js"]

# The native RTC test peer ships Linux glibc bindings. Keep it out of the API.
FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS media-generation-test
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/phone ./apps/phone
COPY --from=runtime-base /app ./
USER node

FROM runtime-base AS runtime
