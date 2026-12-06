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

### Алиса без Docker

Для проверки Алисы отдельно от агента нужен Node.js **18.20+** (для полного проекта по-прежнему нужен Node 22+). Распакуйте проект и откройте терминал в папке с `package.json`. Отдельный CLI загружает корневой `.env` и работает без установки зависимостей, модели, Postgres и Redis. Если своего `.env` ещё нет, создайте его рядом с `package.json`. Существующий файл можно дополнить. Команды `say`, `command` и `scenario` отправляют запрос сразу после Enter.

Скрипт `scripts/alice.mjs` поставляется готовым. После изменений исходников разработчик пересобирает его командой `pnpm build:alice`.

#### Сохранённый сценарий через Яндекс

1. Чтобы проверить уже сохранённый сценарий, в приложении «Дом с Алисой» откройте раздел «Сценарии», найдите карточку с его названием и нажмите ▶. Чтобы создать новый, выберите плюс → Сценарий. Назовите его «Проверка связи». При необходимости добавьте условие «Фраза». В разделе «Тогда» выберите устройство → свою Станцию → «Прочитать текст вслух», введите фразу и сохраните. Проверьте запуск из приложения.
2. Добавьте в `.env` строку `YANDEX_IOT_TOKEN=ваш_токен`. Нужен токен аккаунта владельца с разрешениями `iot:view` и `iot:control`. Если страница Яндекса показывает токен на белом фоне, скопируйте значение целиком. [Получение токена](https://yandex.ru/dev/id/doc/ru/tokens/debug-token)
3. Выполните команды ниже. Первая показывает устройства и сценарии. Вторая запускает сохранённый сценарий по точному имени или ID. Если имена совпадают, используйте ID из списка.

```sh
node scripts/alice.mjs list
node scripts/alice.mjs scenario "Проверка связи"
```

#### Произвольные слова на физической Яндекс Станции

1. Нужен доступный Home Assistant. На Windows его можно запустить в виртуальной машине по [инструкции Home Assistant OS](https://www.home-assistant.io/installation/windows/). Откройте адрес этой машины в браузере с компьютера, где запускаете проект.
2. В Home Assistant установите стороннюю интеграцию **Yandex.Station** через HACS или вручную по инструкции автора. Перезапустите Home Assistant. В настройках устройств добавьте интеграцию Yandex Station, войдите по QR-коду в аккаунт колонки. Найдите свою Станцию в списке сущностей и скопируйте её идентификатор вида `media_player.…`. [Установка и подключение Станции](https://github.com/AlexxIT/YandexStation#установка)
3. В профиле пользователя Home Assistant откройте раздел безопасности и создайте долгосрочный токен доступа. В корневой `.env` добавьте три переменные ниже. Первая — адрес вашего Home Assistant, вторая — его собственный токен, третья — точный ID колонки. [Долгосрочные токены](https://developers.home-assistant.io/docs/auth_api/#long-lived-access-token)

```dotenv
HOME_ASSISTANT_URL=http://homeassistant.local:8123
HOME_ASSISTANT_TOKEN=ваш_токен_home_assistant
YANDEX_STATION_ENTITY_ID=media_player.yandex_station_mini
```

```sh
node scripts/alice.mjs station
node scripts/alice.mjs say "Илья, через десять минут начинается пара."
node scripts/alice.mjs command "Включи мою музыку"
```

Команда `station` показывает, видит ли Home Assistant выбранную колонку. Для `say` меняйте текст в кавычках при каждом запуске. Ответ `accepted: true` означает, что Home Assistant принял вызов. Проверьте звук на колонке. В облачном режиме Yandex.Station ограничивает фразу 100 символами. Для первой проверки подойдёт короткое предложение.

При ошибке соединения откройте адрес `HOME_ASSISTANT_URL` в браузере. Для виртуальной машины можно указать её IP с портом 8123. При HTTP 401/403 проверьте токен именно того сервиса, к которому обращаетесь. При HTTP 404 от команды `station` сверьте `entity_id`. Состояние `unavailable` означает, что Home Assistant видит сущность, но связь с колонкой недоступна.

#### Через диалог с агентом

На настроенном стенде, из корня проекта с Node 22+ и pnpm 10:

```powershell
pnpm install --frozen-lockfile
pnpm infra:up
pnpm dev:cli -- --direct
```

В direct-режиме цикл агента работает в CLI. Нужны работающий шлюз с ключом приложения, модель с поддержкой инструментов и сервисы памяти проекта. При первом развёртывании выполните «Быстрый старт» выше. Для очереди и Telegram запустите `pnpm dev:worker` и в другом терминале `pnpm dev:cli` или `pnpm dev:telegram`. После изменения конфигурации перезапустите процесс, исполняющий инструменты.

В приглашении агента напишите «Алиса, включи музыку». Подтвердите `alice_station_command` клавишей `y`. «Алиса, следующий трек» передаёт новую просьбу той же колонке. «Прочитай на колонке фразу „включи музыку“» вызывает `alice_say` для озвучивания. «Запусти сценарий Проверка связи» вызывает `alice_command` для сохранённого сценария. Для музыки и других обычных команд нужен настроенный Home Assistant с Yandex.Station, как описано выше. Список доступных действий зависит от колонки и аккаунта.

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
