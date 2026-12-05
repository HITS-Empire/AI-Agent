# Песочница ассистента: здесь выполняются все shell-команды и код агента.
# Контейнер запускается без root, без docker.sock, с лимитами CPU/RAM/PID (см. docker-compose.yml).
FROM node:22-bookworm-slim
ARG TARGETARCH

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git jq less libgssapi-krb5-2 libicu72 libssl3 \
    procps python3 python3-pip ripgrep tree unzip zlib1g zsh \
  && rm -rf /var/lib/apt/lists/*

RUN case "$TARGETARCH" in \
      amd64) arch=x64; sha=e261cabc91c78a9afe8d1e5f24731ab0d38204735ab2ec94b0af55102652e10d ;; \
      arm64) arch=arm64; sha=439432cdecf4418413b9a8f547e3ab4d9b40e8e4258913ec3d15fc92c67a9235 ;; \
      *) exit 1 ;; \
    esac \
  && curl -fsSL --retry 3 "https://github.com/PowerShell/PowerShell/releases/download/v7.6.10/powershell-7.6.10-linux-${arch}.tar.gz" -o /tmp/powershell.tar.gz \
  && echo "$sha  /tmp/powershell.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/microsoft/powershell/7 \
  && tar -xzf /tmp/powershell.tar.gz -C /opt/microsoft/powershell/7 \
  && chmod +x /opt/microsoft/powershell/7/pwsh \
  && ln -s /opt/microsoft/powershell/7/pwsh /usr/local/bin/pwsh \
  && rm /tmp/powershell.tar.gz

ENV POWERSHELL_TELEMETRY_OPTOUT=1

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
