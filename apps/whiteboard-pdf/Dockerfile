# Isolated stateless PDF rasterizer & board export worker.
# Carries mupdf-tools + fonts + tini with its own memory cap & oom_score_adj so
# pathological PDFs can never affect live whiteboard rooms.
FROM node:24.22.1-alpine@sha256:6a1c190e17215d844926b0677f4bf87273ff7d5e54db06d3b5b5863ab0b09a3d AS dependencies

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && pnpm --version

COPY apps/whiteboard-pdf/package.json ./apps/whiteboard-pdf/package.json
COPY packages/whiteboard-core/package.json ./packages/whiteboard-core/package.json
COPY packages/primitives/package.json ./packages/primitives/package.json
RUN pnpm install --prod --frozen-lockfile --filter @orbmeet/whiteboard-pdf...

COPY apps/whiteboard-pdf ./apps/whiteboard-pdf
COPY packages/whiteboard-core ./packages/whiteboard-core
COPY packages/primitives ./packages/primitives

FROM node:24.22.1-alpine@sha256:6a1c190e17215d844926b0677f4bf87273ff7d5e54db06d3b5b5863ab0b09a3d

RUN apk add --no-cache \
    tini \
    fontconfig \
    mupdf-tools \
    libwebp-tools \
    font-dejavu \
    font-liberation \
    font-freefont \
    font-noto \
    font-noto-bengali \
    font-noto-cjk \
    font-noto-extra \
    font-noto-math \
    && fc-cache -f

RUN addgroup -S -g 10001 appgroup && adduser -S -u 10001 -G appgroup appuser

WORKDIR /app
COPY --from=dependencies /app /app

USER appuser
WORKDIR /app/apps/whiteboard-pdf
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:8788/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.ts"]
