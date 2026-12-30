# Um Dockerfile, três alvos: panel, voice, routines.
# Os workers rodam TypeScript direto com tsx; o painel é compilado pelo Next.

FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/voice-engine/package.json packages/voice-engine/
COPY packages/tools/package.json packages/tools/
COPY apps/voice/package.json apps/voice/
COPY apps/routines/package.json apps/routines/
COPY apps/panel/package.json apps/panel/
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY packages ./packages
COPY db ./db

FROM base AS routines
# O `lame` converte a gravação da conversa com o atendente para MP3 (`convert_attendant_recording`).
# Só esta imagem precisa dele: o painel só lê o áudio e a voz só grava o WAV.
RUN apk add --no-cache lame
COPY apps/routines ./apps/routines
# A versão por último: declarada antes, invalidaria o cache da instalação a cada release.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION NODE_ENV=production
CMD ["pnpm", "--filter", "@deskvoice/routines", "start"]

FROM base AS voice
COPY apps/voice ./apps/voice
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION NODE_ENV=production
EXPOSE 9092 8090
CMD ["pnpm", "--filter", "@deskvoice/voice", "start"]

FROM base AS panel-build
COPY apps/panel ./apps/panel
ENV NEXT_TELEMETRY_DISABLED=1
# O caminho base (`/voz`) e quem pode embutir o painel (`self`) entram na construção: o Next grava
# os dois no que gera. Vazios, o painel sai na raiz e não aceita ser embutido, como sempre.
ARG PANEL_BASE_PATH=
ARG PANEL_FRAME_ANCESTORS=
ENV PANEL_BASE_PATH=$PANEL_BASE_PATH PANEL_FRAME_ANCESTORS=$PANEL_FRAME_ANCESTORS
RUN pnpm --filter @deskvoice/panel build

FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS panel
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=panel-build /app/apps/panel/.next/standalone ./
COPY --from=panel-build /app/apps/panel/.next/static ./apps/panel/.next/static
COPY --from=panel-build /app/apps/panel/public ./apps/panel/public
# A imagem lembra o próprio caminho base: o healthcheck do Compose e as sondas de install/ o usam.
ARG PANEL_BASE_PATH=
ENV PANEL_BASE_PATH=$PANEL_BASE_PATH
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
EXPOSE 3000
CMD ["node", "apps/panel/server.js"]
