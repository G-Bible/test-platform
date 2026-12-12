ARG NODE_IMAGE=m.daocloud.io/docker.io/library/node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
FROM ${NODE_IMAGE} AS test

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

WORKDIR /checks/frontend
COPY --from=verification frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY --from=verification vitest.config.mjs /checks/vitest.config.mjs
COPY --from=verification frontend/smoke/ ./smoke/

WORKDIR /app
CMD ["node", "/checks/frontend/node_modules/vitest/vitest.mjs", "run", "--config", "/checks/vitest.config.mjs", "--configLoader", "native", "--dir", "/checks/frontend/smoke"]
