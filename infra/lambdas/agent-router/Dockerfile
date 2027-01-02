# Async job-runner image (issue #1138) — the SAME agent-router package
# running as an on-demand ECS Fargate task instead of a Lambda. Built by CDK
# (ContainerImage.fromAsset in agent-platform-stack.ts); the Lambda bundling
# path is untouched and continues to run index.handler.
#
# ARM64 to match the platform's Graviton preference. Node 24 because Node 20 has
# had no security releases since April 2026. Pinned by digest: CDK only rebuilds
# this image when a build input changes, so bump the digest to pick up Debian and
# Node security updates.

FROM public.ecr.aws/docker/library/node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package.json tsconfig.json ./
COPY *.ts ./
RUN npm install --no-audit --no-fund && npx tsc

FROM public.ecr.aws/docker/library/node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

CMD ["node", "dist/job-main.js"]
