# Manager hive-sandbox

Сервис, который по REST создаёт контейнер песочницы, будит его, усыпляет и удаляет. Одновременно работает одна песочница. Протокол, коды ошибок и все настройки — в [спецификации](../../docs/hive-sandbox/spec.md), разделы 4–9.

- Слушает порт `SANDBOX_MANAGER_PORT` (13600). На хосте порт публикуется только на `127.0.0.1`.
- Все запросы, кроме `GET /v1/health` и отчёта активности агента, требуют `Authorization: Bearer <SANDBOX_SERVICE_KEY>`.
- Docker управляет через `docker.sock`. В контейнер песочницы сокет и служебный ключ не попадают.
- Спит песочница, в которой 15 минут (`SANDBOX_IDLE_TIMEOUT_SECONDS`) никто не подключён. Папка проекта остаётся на месте при сне и при удалении.
- Список песочниц и их секреты лежат в `/state/state.json`, в томе `hive-sandbox-state`.

## Запуск

`bun sandbox:up` и `bun sandbox:down` из корня репозитория. Настройки, порты и логи описаны в [инструкции](../../docs/hive-sandbox/local.md). Контейнер задаёт [compose.yaml](../../docker/hive-sandbox/compose.yaml).

Папка проекта уже должна содержать сайт: manager ничего в неё не копирует.

## Проверка

```sh
bun test packages/hive-sandbox-manager
bun --filter @onlook/hive-sandbox-manager typecheck
bun packages/hive-sandbox-manager/scripts/docker-smoke.ts
```

Последняя команда проверяет всё на настоящем Docker, и в Windows тоже: создание, подключение к агенту, лимиты, сон по простою (5 секунд вместо 15 минут), пробуждение, одну песочницу за раз и удаление. Её контейнеры, сеть и том называются `hive-sandbox-smoke-*`, порты 13512 и 13612. В конце она их удаляет.
