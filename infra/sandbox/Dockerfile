# Песочница ассистента: здесь выполняются все shell-команды и код агента.
# Контейнер запускается без root, без docker.sock, с лимитами CPU/RAM/PID (см. docker-compose.yml).
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git jq less procps python3 python3-pip ripgrep tree unzip \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/ ./apps/
COPY packages/ ./packages/

# Устанавливаем Linux-зависимости при сборке, пока доступна сеть
RUN npm install --global "$(node -p "require('./package.json').packageManager")" \
  && pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store \
  && rm -rf /tmp/pnpm-store \
  && npm cache clean --force

USER node

CMD ["sleep", "infinity"]
