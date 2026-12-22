# Manager hive-sandbox

Сервис, который по REST создаёт контейнер песочницы, будит его, усыпляет и удаляет. Одновременно работает одна песочница. Протокол, коды ошибок и все настройки — в [спецификации](../../docs/hive-sandbox/spec.md), разделы 4–9.

- Слушает порт `SANDBOX_MANAGER_PORT` (13600). На хосте порт публикуется только на `127.0.0.1`.
- Все запросы, кроме `GET /v1/health` и отчёта активности агента, требуют `Authorization: Bearer <SANDBOX_SERVICE_KEY>`.
- Docker управляет через `docker.sock`. В контейнер песочницы сокет и служебный ключ не попадают.
- Спит песочница, в которой 15 минут (`SANDBOX_IDLE_TIMEOUT_SECONDS`) никто не подключён. Папка проекта остаётся на месте при сне и при удалении.
- Список песочниц и их секреты лежат в `/state/state.json`, в томе `hive-sandbox-state`.

## Запуск

Сначала нужен образ `hive-sandbox-base`, его собирает [docker/hive-sandbox](../../docker/hive-sandbox/README.md). Из корня репозитория:

```sh
bun --filter @onlook/hive-sandbox-manager bundle
docker build -t hive-sandbox-manager docker/hive-sandbox-manager
docker network create hive-sandbox
docker run -d --name hive-sandbox-manager --network hive-sandbox -p 127.0.0.1:13600:13600 -v /var/run/docker.sock:/var/run/docker.sock -v hive-sandbox-state:/state -v "<папка проекта>:/project:ro" -e "SANDBOX_PROJECT_DIR=<папка проекта>" -e SANDBOX_PROJECT_MOUNT=/project -e "SANDBOX_SERVICE_KEY=<ключ, не короче 16 символов>" hive-sandbox-manager
```

Папка проекта — абсолютный путь на хосте, в Windows обычный путь с диском, например `C:\DITT\closelook-demo`. Папка уже должна содержать сайт: manager ничего в неё не копирует.

Логи: `docker logs hive-sandbox-manager` и `docker logs hive-sandbox-<id>`.

## Проверка

```sh
bun test packages/hive-sandbox-manager
bun --filter @onlook/hive-sandbox-manager typecheck
bun packages/hive-sandbox-manager/scripts/docker-smoke.ts
```

Последняя команда проверяет всё на настоящем Docker, и в Windows тоже: создание, подключение к агенту, лимиты, сон по простою (5 секунд вместо 15 минут), пробуждение, одну песочницу за раз и удаление. Её контейнеры, сеть и том называются `hive-sandbox-smoke-*`, порты 13512 и 13612. В конце она их удаляет.
