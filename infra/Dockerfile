# One image for every DevFlow Node service (api, worker, detector, web).
# docker-compose picks the command per service. Build context: repo root.
FROM node:22-bookworm-slim

ENV NEXT_TELEMETRY_DISABLED=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN npm install -g pnpm@12.29.0 && npm cache clean --force

WORKDIR /app

# Dependencies first, so source changes do not reinstall them.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY services/detector/package.json services/detector/
COPY simulator/package.json simulator/
COPY eval/package.json eval/
RUN pnpm install --frozen-lockfile

COPY . .

# The browser-facing API URL is compiled into the dashboard bundle.
ARG NEXT_PUBLIC_API_URL=http://localhost:3000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
RUN pnpm build && chown -R node:node /app/apps/web/.next

USER node
CMD ["node", "apps/api/dist/main.js"]
