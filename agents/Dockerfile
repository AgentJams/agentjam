FROM node:24-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
ARG AGENT
RUN pnpm --filter "./agents/${AGENT}..." build \
 && pnpm --filter "./agents/${AGENT}" deploy --prod /out

FROM node:24-slim
ENV NODE_ENV=prod
WORKDIR /app
COPY --from=build /out .
USER node
CMD ["node", "dist/index.js"]
