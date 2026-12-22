# Агент hive-sandbox: файлы и наблюдение

Программа внутри контейнера песочницы. Слушает WebSocket JSON-RPC на пути `/_agent` и выполняет файловые операции из контракта (`docs/hive-sandbox/spec.md`, пакет `@onlook/hive-sandbox-contract`).

Уже есть: проверка токена сессии, пути внутри корня проекта, `fs.read`, `fs.write`, `fs.stat`, `fs.list`, `fs.rename`, `fs.copy`, `fs.remove`, `fs.mkdir`, архив `fs.archive` кусками base64 и `fs.watch` с опросом. `ping` отвечает `{ "pong": true }`. Отчёт активности на manager подписывается и отправляется, если задан `SANDBOX_MANAGER_INTERNAL_URL`; ошибка связи только пишется в лог.

Команды, задача `dev`, терминал и git (`exec.*`, `task.*`, `pty.*`, `git.status`) отвечают `-32012` `not_implemented`. Их заменит следующая задача: `createDefaultRouter()` и затем `router.register('exec.run', handler)` перед `startAgent`. Прокси превью подключается аргументом `preview` у `startAgent`. Без него любой путь, кроме `/_agent`, отвечает 404.

Без `SANDBOX_ID` или `SANDBOX_SESSION_SECRET` процесс не слушает порт и не завершается. Так базовый образ остаётся пригодным для `docker exec`, пока manager не передаст секрет.

## Проверка

Из корня репозитория, после `bun install`:

```sh
bun test packages/hive-sandbox-agent
bun --filter @onlook/hive-sandbox-agent typecheck
```

Тесты покрывают обход пути (`../` и симлинк наружу), отказ токена, чтение и запись, список, удаление, переименование, копирование, каталог, события watch (add, change, rename, remove и исключения) и архив.

Образ с демо-сайтом, если есть Docker:

```sh
bun packages/hive-sandbox-agent/scripts/docker-smoke.ts
```

Скрипт собирает бандл, образ `hive-sandbox-base`, контейнер `hive-sandbox-agent-smoke` и проверяет сокет с хоста. Порт на хосте — `13511`, не 3100, 8083 и не 55320–55329. Контейнер в конце удаляется.
