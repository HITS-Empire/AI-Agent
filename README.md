# Персональный ассистент

Персональный ИИ-ассистент: самописное ядро агента (цикл, нативный tool calling, MCP, compaction) и harness
(LLM-шлюз LiteLLM, память на pgvector, Telegram + CLI с общей очередью, Docker-песочница, трассировка в Phoenix,
личный календарь на Radicale, расписание ТГУ из TSU.InTime).

Учебный проект, Т-Банк Образование, практика 2.5, модуль 1. Задание — [docs/ASSIGNMENT.md](docs/ASSIGNMENT.md),
план — [docs/PLAN.md](docs/PLAN.md), правила разработки — [AGENTS.md](AGENTS.md).

## Требования

- Node 22+ и pnpm 10 (`corepack enable` или `corepack pnpm@10.34.9 …`)
- Docker: на macOS — [OrbStack](https://orbstack.dev) (`brew install orbstack`), он легче Docker Desktop
- Подписка ChatGPT с Codex (Plus/Pro/Business) — только для работы с живой моделью. Без неё всё, кроме ответов модели,
  работает на заглушке `assistant-mock` (см. «Без подписки»)

## Быстрый старт

```bash
pnpm install
cp .env.example .env            # заполнить LITELLM_MASTER_KEY, LITELLM_SALT_KEY (openssl rand -hex 32)
pnpm sandbox:build              # образ песочницы
mkdir -p .secrets/chatgpt .secrets/radicale
printf 'owner:%s\n' "$(openssl rand -hex 16)" > .secrets/radicale/users   # пароль для Radicale → CALDAV_PASSWORD в .env
pnpm infra:up                   # postgres+pgvector, redis, litellm, phoenix, ollama, radicale, searxng
docker compose exec ollama ollama pull bge-m3   # модель эмбеддингов для памяти
```

Если что-то не стартует:

- `docker: command not found` после установки OrbStack — старая ссылка `/usr/local/bin/docker` от Docker Desktop.
  Удалить её или добавить в PATH `/Applications/OrbStack.app/Contents/MacOS/xbin`; вместо `docker compose` подойдёт `docker-compose`.
- Порт 5432 занят локальным PostgreSQL — в `.env` задать `POSTGRES_PORT=5433` и поправить порт в `DATABASE_URL`.
- `docker.litellm.ai` отвечает 502 — взять образ с GitHub: `LITELLM_IMAGE=ghcr.io/berriai/litellm`, `LITELLM_TAG=main-stable`.

### Вход в ChatGPT для шлюза (один раз)

LiteLLM ходит в модели по подписке ChatGPT через провайдер `chatgpt/` ([документация](https://docs.litellm.ai/docs/providers/chatgpt)).
Шлюз не может сам пройти device-code вход, поэтому логинимся заранее, токены попадают в `.secrets/chatgpt/auth.json`:

```bash
docker compose run --rm --no-deps --entrypoint python \
  litellm -c "from litellm.llms.chatgpt.authenticator import Authenticator; Authenticator().get_access_token()"
docker compose restart litellm
```

Открыть ссылку, войти, ввести код. Перед этим в настройках безопасности ChatGPT должен быть разрешён вход по device code.

Важно:

- Это отдельный логин, **не** `~/.codex/auth.json`: refresh-токен одноразовый, общий файл сломает Codex CLI.
- Подписку одного человека нельзя использовать для запросов другого (условия OpenAI), поэтому вход делается только
  на машине владельца подписки.

### Без подписки

В `.env` поставить `ASSISTANT_MODEL_MAIN=assistant-mock` и `ASSISTANT_MODEL_FAST=assistant-mock`:
шлюз отвечает фиксированным текстом и не ходит к провайдеру за ответами, сводками и извлечением фактов.
Учёт, ключи, очередь, интерфейсы и логи работают как обычно. Сценарии с вызовами инструментов тестируются в коде
через `FakeLlmClient` из `@assistant/core`.

### Ключ приложения с бюджетом

```bash
curl -s http://127.0.0.1:4000/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H "Content-Type: application/json" \
  -d '{"key_alias":"assistant-app","max_budget":20,"budget_duration":"30d","models":["assistant-main","assistant-fast","assistant-embed"]}'
```

Полученный ключ — в `LITELLM_API_KEY` в `.env`. Бюджет считается в «условных долларах» по ценам из `infra/litellm/config.yaml`.
Для запуска без подписки выдайте ключ с моделями `["assistant-mock","assistant-embed"]`.

Если стенд уже развёрнут, сверьте параметры с `.env.example`. Текущие имена моделей и переменных — `assistant-*`
и `ASSISTANT_*`. Для ключа с ограниченным списком моделей нужны текущие алиасы. У Compose теперь проект
`assistant`. Для запуска рядом с прежним стендом задайте свободные порты и используйте отдельные настройки
подключения к Postgres и Redis. История, расходы и трассировки прежнего стенда хранятся в его томах.

### Запуск

```bash
pnpm dev:worker            # worker: цикл агента, очередь, песочница
pnpm dev:cli               # очередь: задача уходит worker-у, ответ приходит по Redis (та же сессия, что у Telegram)
pnpm dev:cli -- --direct   # рантайм агента прямо в CLI: память, compaction, инструменты; /usage — расход
pnpm dev:telegram          # Telegram-бот, та же сессия owner:main (нужны TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID и worker)
```

### GitHub (MCP)

Агент читает GitHub через официальный удалённый MCP-сервер GitHub (`config/mcp.json`) в режиме только чтения
(`X-MCP-Readonly: true`). Нужен fine-grained токен: https://github.com/settings/personal-access-tokens →
нужные репозитории, права **только Read**: Contents, Issues, Pull requests, Actions (Metadata добавится сам).
Токен — в `GITHUB_TOKEN` в `.env`. Без токена навык GitHub читает публичные данные через REST API.

### Docker-песочница

`pnpm sandbox:build` собирает образ с Bash, Zsh и PowerShell 7. Агент выполняет команды и код только
в контейнерах. Для локального MCP-сервера (`command`, `args`) установите исполняемый файл
в образ песочницы или положите его в workspace. `cwd` задаётся относительно workspace,
переменные передаются из поля `env`. Сеть в песочнице отключена. Для удалённых серверов используйте
MCP Streamable HTTP (`url`).

### Алиса (Умный дом)

`alice_devices` и `alice_command` ходят в API Яндекс Умного дома (`https://api.iot.yandex.net`) от имени владельца.
Нужен OAuth-токен приложения с правами `iot:view` и `iot:control`: его кладут в `YANDEX_IOT_TOKEN` в `.env`.
Как завести приложение и отладочный токен — в протоколе платформы:
https://yandex.ru/dev/dialogs/smart-home/doc/ru/concepts/platform-protocol.
Без токена инструменты отвечают, что дом не подключён. Команда, которая меняет устройство, группу или сценарий,
спрашивает подтверждение владельца. Подробности — docs/TOOLS.md.

Маршрутизация моделей, бюджеты и запрет обхода шлюза — docs/GATEWAY.md.

## Где смотреть

| Что                                      | Адрес                    |
| ---------------------------------------- | ------------------------ |
| LiteLLM Admin UI: ключи, бюджеты, расход | http://localhost:4000/ui |
| Phoenix: трассировка вызовов             | http://localhost:6006    |
| Radicale: личный календарь (CalDAV)      | http://localhost:5232    |

## Проверки

```bash
pnpm check   # ядро без зависимостей + typecheck + eslint + prettier + тесты
pnpm check:budget   # живая проверка: ключ с крошечным бюджетом получает 422 budget_exceeded
pnpm test    # только тесты (node:test, сценарии на FakeLlmClient, без токенов)

# интеграционные тесты на живых Postgres и Redis из compose
TEST_DATABASE_URL="$DATABASE_URL" TEST_REDIS_URL=redis://127.0.0.1:6379 pnpm test
```
