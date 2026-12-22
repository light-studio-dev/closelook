# Агент hive-sandbox

Программа внутри контейнера песочницы. Слушает один порт (`SANDBOX_GATEWAY_PORT`, по умолчанию 13500).

- Путь `/_agent` — WebSocket JSON-RPC. Нужен токен сессии. Обычный `GET` с тем же токеном отвечает состоянием задачи `dev` и соединением не считается.
- Любой другой путь — превью: HTTP и WebSocket (HMR) уходят на `127.0.0.1:3000`, где слушает `next dev`. Токен для превью не нужен.
- Если имя хоста не равно `SANDBOX_PREVIEW_HOST`, ответ **421**. Пока порт dev не слушает, ответ **502** с текстом `dev server is not ready`. Промежуточной страницы нет.

Файлы: `fs.read`, `fs.write`, `fs.stat`, `fs.list`, `fs.rename`, `fs.copy`, `fs.remove`, `fs.mkdir`, архив `fs.archive` и `fs.watch`. `ping` отвечает `{ "pong": true }`.

Команды: `exec.run` (строка для `sh -lc`, ненулевой код — ошибка `-32010`, таймаут — код 124) и фоновые `exec.spawn`, `exec.open`, `exec.restart`, `exec.kill`. Вывод фонового процесса — уведомления `exec.output`.

Задача `dev`: при старте контейнера и при перезапуске выполняется `SANDBOX_SETUP_COMMAND` (`bun install`), затем `SANDBOX_DEV_COMMAND` (`bun run dev`). Если установка не удалась, но `node_modules` есть, сайт всё равно запускается. Пока идёт установка или порт ещё не принял соединение, `task.get` возвращает `starting`. Дальше `running`, после `task.stop` — `stopped`, при ошибке установки без `node_modules` — `error`. `task.open` отдаёт хвост лога (`SANDBOX_TASK_LOG_BYTES`), затем идут `task.output`. `task.setup` выполняет установку и возвращает `{ output, exitCode }` даже при ненулевом коде.

Терминал: `pty.create`, `pty.open`, `pty.write`, `pty.resize`, `pty.run`, `pty.kill`. Оболочка — интерактивный `bash`, если он есть, иначе `sh`. Каталог — корень проекта, `TERM=xterm-256color`.

`git.status` возвращает `{ changedFiles: string[] }`. Нет каталога `.git` — пустой массив. Иначе разбор `git status --porcelain=v1 -z -uall`: изменённые, добавленные, удалённые и неотслеживаемые пути, каталоги неотслеживаемого дерева перечислены файлами.

Дочерние процессы не наследуют `SANDBOX_SESSION_SECRET`. Остановка и закрытие убивают дерево процессов. Хвост вывода ограничен `SANDBOX_TASK_LOG_BYTES`. Поток в сокет ждёт, пока буфер WebSocket не сдуется.

Без `SANDBOX_ID` или `SANDBOX_SESSION_SECRET` процесс не слушает порт и не завершается. Так базовый образ остаётся пригодным для `docker exec`, пока manager не передаст секрет. Отчёт активности на manager подписывается и отправляется, если задан `SANDBOX_MANAGER_INTERNAL_URL`; ошибка связи только пишется в лог.

## Проверка

Из корня репозитория, после `bun install`:

```sh
bun test packages/hive-sandbox-agent
bun --filter @onlook/hive-sandbox-agent typecheck
```

Тесты покрывают файлы и watch, код выхода команды, вырезание секрета из окружения, жизненный цикл задачи `dev` (включая `starting`), ввод и размер терминала, прокси превью вместе с websocket HMR и `git.status` как массив путей.

Образ с демо-сайтом, если есть Docker:

```sh
bun packages/hive-sandbox-agent/scripts/docker-smoke.ts
```

Скрипт работает и в Windows. Он собирает бандл, образ `hive-sandbox-base`, контейнер `hive-sandbox-agent-smoke` и проверяет сокет, страницу превью и websocket HMR с хоста. Порт на хосте — `13511`, не 3100, 8083 и не 55320–55329. Контейнер в конце удаляется. Первый `bun install` и подъём `next dev` на 1 CPU занимают несколько минут.
