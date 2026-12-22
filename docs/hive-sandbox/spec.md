# Контракт hive-sandbox

Статус: контракт задачи T1 (CLOS-5). Реализация manager, агента и `HiveSandboxProvider` идёт по этому документу и по пакету `@onlook/hive-sandbox-contract`.

Протокол версии **1** (`HIVE_SANDBOX_PROTOCOL_VERSION`). Поля можно добавлять. Удаление поля, смена смысла или смена формата токена поднимают версию.

Пакет содержит типы запросов и ответов, сообщения WebSocket, коды ошибок, значения по умолчанию и три чистые функции адреса (`buildPreviewUrl`, `buildAgentUrl`, `containerName`). Сервиса в пакете нет. Поведение CodeSandbox этот документ не меняет.

Исходные решения — дизайн `closelook-sandbox-design` (2026-12-08). Где код Closelook расходится с дизайном, это записано в разделе [Расхождения с документом](#расхождения-с-документом), и контракт там явно выбирает сторону.

## 1. Что договариваемся

Четыре стороны:

| Сторона | Где живёт в MVP | Как говорит |
|---|---|---|
| Сервер Closelook | процесс на ноутбуке, tRPC | REST manager, служебный ключ |
| Браузер редактора | `localhost:3100` | WebSocket агента с токеном сессии. Служебного ключа у браузера нет |
| Manager | контейнер `hive-sandbox-manager` | REST. На хост порт опубликован только на `127.0.0.1` |
| Агент | внутри контейнера `hive-sandbox-<id>` | WebSocket JSON-RPC на том же порту, что и превью |

Превью сайта и агент делят один порт шлюза. Превью — обычный HTTP (и WebSocket HMR) на `next dev`. Агент — путь `/_agent`.

Одновременно **запущен** один контейнер песочницы. Лимиты: 1 CPU, 2 ГБ RAM, попытка лимита диска 3 ГБ. Простой 15 минут останавливает контейнер, папка проекта на диске остаётся.

Корень проекта внутри контейнера — `/workspace`. Это bind mount одной папки хоста.

## 2. Границы MVP

В протоколе есть методы, которые продукт MVP не вызывает. Они помечены в таблице раздела 11 как `later`. Manager отвечает на них **501** `not_implemented`, а не 404: 404 означал бы «песочницы нет».

Вне продуктового MVP, методы при этом описаны:

- форк и ветки (`POST /v1/sandboxes/:id/fork`);
- импорт из git (`POST /v1/sandboxes/from-git`);
- публикация Freestyle. `fs.copy` в протоколе есть, потому что метод есть у `Provider`, но сценарий публикации не проверяется;
- ИИ-чат. Он ходит в `runCommand` и в файлы через sync engine. Методы общие, отдельной проверки чата нет.

`CODE_PROVIDER` в Closelook этим контрактом не переключается. Значение для будущего провайдера — `hive_sandbox`. Пока в приложении по умолчанию остаётся CodeSandbox.

## 3. Адреса и шлюз

Значения по умолчанию не пересекаются с портами Closelook `3100`, `8083` и `55320–55329`.

| Что | Адрес по умолчанию |
|---|---|
| Превью | `http://<id>.sbx.localhost:13500` |
| Агент | `ws://<id>.sbx.localhost:13500/_agent` |
| Manager с хоста | `http://127.0.0.1:13600` |
| Manager из сети Docker | `http://hive-sandbox-manager:13600` |
| `next dev` | `127.0.0.1:3000` **внутри** контейнера, на хост не публикуется |

Шаблон превью — `SANDBOX_PREVIEW_BASE_URL`, по умолчанию `http://{id}.sbx.localhost:{port}`.

- `{id}` обязателен. Без него `buildPreviewUrl` бросает ошибку, и manager не стартует.
- `{port}` необязателен. Если он есть, подставляется **порт шлюза**, не порт 3000.
- Другая конструкция в фигурных скобках (`{foo}`, `{id`, `id}`, `{}`) — тоже ошибка `buildPreviewUrl`: после подстановки `{id}` и `{port}` в строке не должно остаться `{` или `}`.
- Обе стороны вызывают `buildPreviewUrl` / `buildAgentUrl` из пакета контракта, а не собирают строку сами.
- `buildAgentUrl` меняет `http` на `ws` и `https` на `wss`, путь заменяет на `/_agent`, query и hash снимает.

Правила шлюза, все на одном слушающем порту:

1. Имя хоста (без порта) равно `SANDBOX_PREVIEW_HOST`, который manager кладёт в контейнер. Если переменной нет, это `<id>.sbx.localhost`. Иначе **421**. Запрос на `localhost:13500` превью не отдаёт: origin должен быть `<id>.sbx.localhost`.
2. Путь ровно `/_agent` — WebSocket агента. Нужен токен. Другие пути под `/_agent/...` не используются. Обычный `GET` на этот путь с токеном в `Authorization` отвечает `{ "dev": { "taskId": "dev", "state": "running", "port": 3000 } }`. Так состояние узнаёт manager: это не соединение, поэтому сну оно не мешает.
3. Любой другой путь, включая `/_next/webpack-hmr`, проксируется на `127.0.0.1:<SANDBOX_DEV_PORT>` вместе с заголовками `Upgrade` и `Connection`. Токен агента для превью и для HMR **не** нужен и на `next dev` не передаётся. Заголовок `Authorization` самого сайта проходит.
4. Пока dev-порт не слушает, шлюз отвечает **502** текстом `dev server is not ready`. Промежуточной страницы согласия нет. Когда порт слушает, шлюз ждёт ответа без предела по времени: первая сборка страницы бывает дольше 10 секунд.
5. Агент слушает шлюз сразу, ещё до `bun install`. Файловый WebSocket доступен во время установки зависимостей.

Контейнер песочницы публикует порт только пока он запущен: `127.0.0.1:<gatewayPort>:<gatewayPort>`. Спящий контейнер порт не держит, поэтому следующая песочница может занять тот же порт.

Имя контейнера — `containerName(id)` → `hive-sandbox-<id>`. Manager — `hive-sandbox-manager`. Том состояния — `hive-sandbox-state`. Сеть — `hive-sandbox-net`. Чужие контейнеры и общая очистка Docker в инструкции не используются.

Флаги контейнера песочницы, которые manager обязан выставить:

- `--cpus`, `--memory` и `--memory-swap` равный памяти (без дополнительного swap);
- пользователь не root, `--security-opt no-new-privileges`, без `--privileged`;
- `docker.sock` в контейнер не монтируется;
- bind mount только папки проекта на `/workspace`;
- `--init` не ставится: `tini` уже есть в образе, а процесс 1 от Docker сохранил бы секрет песочницы в своём окружении;
- попытка лимита диска `SANDBOX_DISK_MB`. Если демон отклоняет лимит, контейнер всё равно стартует, в статусе `limits.diskLimitEnforced: false`, а `GET /v1/sandboxes/:id` показывает занятое место в `limits.diskUsedMb`.

## 4. Настройки

Переменные, которые задаёт окружение. В пакете имена лежат в `HIVE_SANDBOX_ENV`, числа и строки по умолчанию — в `HIVE_SANDBOX_DEFAULTS`.

| Переменная | По умолчанию | Кто читает | Смысл |
|---|---|---|---|
| `CODE_PROVIDER` | не меняем; для hive — `hive_sandbox` | Closelook, с T8 | Выбор провайдера |
| `SANDBOX_PREVIEW_BASE_URL` | `http://{id}.sbx.localhost:{port}` | Closelook и manager | Шаблон превью |
| `SANDBOX_GATEWAY_PORT` | `13500` | manager, публикация порта | Порт превью и агента на хосте и в контейнере |
| `SANDBOX_MANAGER_PORT` | `13600` | manager, Closelook | Порт REST |
| `SANDBOX_MANAGER_HOST` | `127.0.0.1` | публикация порта manager | Интерфейс на хосте |
| `SANDBOX_MANAGER_URL` | `http://127.0.0.1:13600` | сервер Closelook | Базовый URL manager |
| `SANDBOX_MANAGER_INTERNAL_URL` | `http://hive-sandbox-manager:13600` | агент | Куда слать активность |
| `SANDBOX_SERVICE_KEY` | нет, обязательно, длина ≥ 16 | Closelook и manager | Служебный ключ. В контейнер песочницы не попадает |
| `SANDBOX_PROJECT_DIR` | нет, обязательно для create | manager | Абсолютный путь папки на хосте |
| `SANDBOX_PROJECT_MOUNT` | нет | manager | Та же папка внутри контейнера manager, только для чтения. По ней manager замечает, что папки проекта нет |
| `SANDBOX_STATE_DIR` | `/state` | manager | Каталог файла состояния, сюда подключён том `hive-sandbox-state` |
| `SANDBOX_IMAGE` | `hive-sandbox-base` | manager | Образ песочницы |
| `SANDBOX_NETWORK` | `hive-sandbox-net` | manager | Сеть Docker, в которой manager и песочницы видят друг друга |
| `SANDBOX_WORKSPACE_DIR` | `/workspace` | агент | Корень внутри контейнера |
| `SANDBOX_CONTAINER_PREFIX` | `hive-sandbox-` | manager | Префикс имён |
| `SANDBOX_IDLE_TIMEOUT_SECONDS` | `900` | manager | Сон |
| `SANDBOX_ACTIVITY_INTERVAL_SECONDS` | `60` | агент | Период отчёта, пока сокет открыт |
| `SANDBOX_SESSION_TTL_SECONDS` | `3600` | manager | Срок токена |
| `SANDBOX_SESSION_CLOCK_SKEW_SECONDS` | `30` | manager и агент | Допуск часов |
| `SANDBOX_DEV_COMMAND` | `bun run dev` | агент | Команда задачи `dev` |
| `SANDBOX_DEV_PORT` | `3000` | агент | Порт `next dev` внутри контейнера |
| `SANDBOX_SETUP_COMMAND` | `bun install` | агент | Установка зависимостей перед каждым запуском `dev` |
| `SANDBOX_SETUP_TIMEOUT_SECONDS` | `1800` | агент | Предел `bun install` |
| `SANDBOX_WATCH_POLLING` | `true` | агент | Опрос bind mount |
| `SANDBOX_WATCH_POLL_MS` | `1000` | агент | Интервал опроса |
| `SANDBOX_CPUS` | `1` | manager | Лимит CPU |
| `SANDBOX_MEMORY_MB` | `2048` | manager | Лимит RAM |
| `SANDBOX_DISK_MB` | `3072` | manager | Лимит диска |
| `SANDBOX_MAX_RUNNING` | `1` | manager | Сколько контейнеров запущено. В MVP только `1`: порт шлюза один на всех |
| `SANDBOX_ARCHIVE_CHUNK_BYTES` | `262144` | агент | Размер куска архива до base64 |
| `SANDBOX_TASK_LOG_BYTES` | `524288` | агент | Хвост лога задачи `dev` |
| `SANDBOX_EXEC_TIMEOUT_MS` | `60000` | агент | Таймаут `exec.run`, если клиент не прислал свой |
| `SANDBOX_MAX_MESSAGE_BYTES` | `33554432` | агент | Предел одного текстового кадра WebSocket |

Настройки агента, которые заданы для manager, он передаёт в каждую песочницу.

Путь `C:\DITT\closelook-demo` из дизайна — пример, не значение по умолчанию. Без `SANDBOX_PROJECT_DIR` create отвечает 400 `project_dir_unset`.

Manager сам записывает в контейнер, это не настройки разработчика:

| Переменная | Откуда |
|---|---|
| `SANDBOX_ID` | id этой песочницы |
| `SANDBOX_SESSION_SECRET` | 32 случайных байта, base64. Свой секрет на песочницу, хранится в состоянии manager |
| `SANDBOX_PREVIEW_HOST` | hostname из `buildPreviewUrl`, без порта |
| `SANDBOX_MANAGER_INTERNAL_URL` | как в таблице выше |
| `WATCHPACK_POLLING` | значение `SANDBOX_WATCH_POLL_MS` у процесса `dev`, когда включён опрос. Число — миллисекунды, а `true` означало бы пять секунд |
| `CHOKIDAR_USEPOLLING` | `true` у процесса `dev`, когда включён опрос |

При `SANDBOX_WATCH_POLLING=true` агент следит за файлами опросом, а не только через inotify: bind mount с Windows события inotify теряет. То же относится к `next dev`: Turbopack в Next.js 16.0.7 не видит правок в папке Windows ни по событиям, ни опросом, поэтому демо-сайт запускает `next dev --webpack`.

## 5. Идентификатор

Manager выдаёт id сам. Формат ровно `sbx` и 8 шестнадцатеричных символов в нижнем регистре, пример `sbx01234567`. Регулярка `SANDBOX_ID_PATTERN` совпадает с этим форматом и ни с чем шире:

```text
^sbx[0-9a-f]{8}$
```

Id — метка DNS и суффикс имени контейнера. Имя вроде `manager` не проходит, поэтому `hive-sandbox-<id>` не столкнётся с контейнером `hive-sandbox-manager`. Клиент свой id в create не присылает.

## 6. Аутентификация manager

Слушающий сокет **процесса** внутри контейнера manager — `0.0.0.0:13600`, иначе агент из другого контейнера не достучится. Публикация порта Docker на хост — только `127.0.0.1:13600:13600`. С других интерфейсов хоста порта нет. Почему процесс не сидит на `127.0.0.1`, сказано в расхождениях.

Заголовок всех методов, кроме `GET /v1/health` и отчёта активности:

```http
Authorization: Bearer <SANDBOX_SERVICE_KEY>
```

Ключ в query не принимается. Сравнение с постоянным временем. Нет заголовка или ключ не тот — **401**:

```json
{
  "error": {
    "code": "unauthorized",
    "message": "Service key rejected",
    "reason": "invalid_credentials"
  }
}
```

`reason: "missing_credentials"`, если заголовка нет.

`GET /v1/health` без ключа. Тело: `{ "ok": true, "protocolVersion": 1 }`.

Тела запросов и ответов — `application/json; charset=utf-8`. Неизвестные поля в v1 игнорируются. Не хватает обязательного поля — 400 `invalid_body`.

Коды ошибок manager:

| HTTP | `error.code` | Когда |
|---|---|---|
| 400 | `bad_request` | Тело, id, путь |
| 401 | `unauthorized` | Ключ или подпись активности |
| 404 | `not_found` | Нет такой песочницы |
| 409 | `conflict` | Зарезервирован, в MVP штатные переходы его не возвращают |
| 501 | `not_implemented` | fork и from-git |
| 503 | `unavailable` | Docker не ответил (`docker_unavailable`) или песочница не запустилась (`start_failed`): нет образа, занят порт, контейнер сразу завершился. Подробность в `message` |

Поле `message` — короткая английская строка для лога. Поле `reason` — стабильный машинный код из `MANAGER_ERROR_REASON`.

## 7. Токен сессии

Токен выпускает только manager, в ответе `POST /start`. Агент проверяет его на апгрейде WebSocket. Превью токен не требует.

Формат, три сегмента через точку:

```text
hs1.<payloadBase64url>.<sigBase64url>
```

`payloadBase64url` — UTF-8 JSON без пробелов, base64url без `=`. Порядок ключей: `v`, `sid`, `iat`, `exp`, и `sub`, если он есть.

```json
{"v":1,"sid":"sbx01234567","iat":1733680000,"exp":1733683600}
```

`iat` и `exp` — unix-секунды. `sid` — id песочницы. `sub` — необязательная метка из `CreateSessionInput.args.id` (у Closelook это укороченный id пользователя). На права она не влияет: в MVP пользователь один.

Подпись: HMAC-SHA256, ключ — `SANDBOX_SESSION_SECRET` **этой** песочницы, сообщение — байты ASCII строки `hs1.<payloadBase64url>` (первые два сегмента и точка между ними). Результат — 32 байта в base64url без `=`.

Проверка, по порядку. Любой сбой закрывает сокет кодом `4401`, JSON-RPC ещё не начался:

1. Ровно три непустых сегмента, первый равен `hs1`.
2. HMAC совпал (сравнение с постоянным временем).
3. JSON payload разбирается в объект с `v === 1`, строковым `sid`, числами `iat` и `exp`.
4. `sid` равен `SANDBOX_ID` этого контейнера. Иначе close `4404`.
5. `exp + skew >= now` и `iat - skew <= now`. `skew` — `SANDBOX_SESSION_CLOCK_SKEW_SECONDS`.

В MVP открытый сокет по истечении `exp` не рвётся. Новый токен клиент берёт повторным `start` (так уже устроен `SessionManager.restartProvider`). До нескольких пользователей сокет при истечении `exp` нужно закрывать, см. раздел 14.

Токен передаётся query-параметром `token`, потому что браузерный `WebSocket` не ставит заголовок `Authorization`. Небраузерный клиент может вместо этого прислать `Authorization: Bearer <token>`. Если присланы оба, они совпадают. Query в логах шлюза не пишется.

Необязательный query `v`. Если он есть и не равен `1`, close `4400`.

Контрольный вектор. Секрет `test-secret`, payload выше. Токен:

```text
hs1.eyJ2IjoxLCJzaWQiOiJzYngwMTIzNDU2NyIsImlhdCI6MTczMzY4MDAwMCwiZXhwIjoxNzMzNjgzNjAwfQ.6F57owEKZul7aMp_Phva6N0wAzK1Rs_z-L3-gSu6CBg
```

Срок по умолчанию — 3600 секунд с `iat`. Каждый `start` выпускает новый токен. Старые до `exp` тоже проходят проверку: секрет тот же.

### Отчёт активности

Агент шлёт его на `POST /v1/sandboxes/:id/activity` по `SANDBOX_MANAGER_INTERNAL_URL`:

- один раз, когда шлюз начал слушать, с `activeConnections: 0`, если сокетов ещё нет;
- при каждом изменении числа сокетов, включая переход в ноль;
- не реже чем раз в `SANDBOX_ACTIVITY_INTERVAL_SECONDS`, только пока сокетов больше нуля.

Пока сокетов ноль, периодических отчётов нет. Иначе нулевой отчёт раз в минуту сдвигал бы отметку времени, и сон не наступал бы. Если manager нулевой отчёт не принял, агент повторяет его, пока manager его не примет или пока кто-нибудь не подключится.

Тело:

```json
{ "at": "2026-12-08T20:15:00.000Z", "activeConnections": 1 }
```

Подпись, если нет служебного ключа: заголовок `X-Hive-Sandbox-Signature`, нижний hex HMAC-SHA256. Сообщение — три поля, между ними байт перевода строки `0x0A`. Это не два символа `\` и `n`.

```text
<sandboxId>
<at>
<activeConnections>
```

`activeConnections` — десятичное число без ведущих нулей, как в JSON. Ключ HMAC — секрет этой песочницы. `|now - at|` больше skew — 401 `activity_skew`. Подпись не сошлась — 401 `activity_signature`.

Тот же метод принимает `Authorization: Bearer <service key>` без HMAC. Так сервер Closelook может отметить активность сам. Если заголовок Authorization есть и ключ неверный, HMAC уже не смотрится.

Каждый принятый отчёт записывает `lastActiveConnections` равным присланному `activeConnections` и `lastActivityAt = at`.

Сон по простою один и только такой. Песочница в `running` засыпает, когда последний принятый отчёт показал `lastActiveConnections === 0` и с его `lastActivityAt` прошло **больше** `SANDBOX_IDLE_TIMEOUT_SECONDS` (по умолчанию 15 минут). Пока `lastActiveConnections` равен `null` или больше нуля, простой контейнер не останавливает, даже если отчёт давно не приходил. Явный `POST /sleep` останавливает сразу и от этого правила не зависит. `POST /start` ставит `lastActivityAt` в текущее время, то есть у редактора снова есть полный срок, чтобы подключиться. Если контейнер спал, перед запуском `lastActiveConnections` становится `null`, и отсчёт начинает первый нулевой отчёт агента. Если контейнер уже работал, число не сбрасывается: ноль агент повторно не пришлёт, и песочница, к которой никто не подключился, не уснула бы никогда.

## 8. Жизненный цикл

Состояния `SandboxPhase`: `starting`, `running`, `sleeping`, `deleted`, `error`. Отдельной фазы `creating` нет: `POST /v1/sandboxes` создаёт контейнер и сразу отвечает `starting` или `running`.

```text
create → starting → running
running → sleeping     последний отчёт с 0 соединений и прошло больше 15 минут, либо POST /sleep
sleeping → running     POST /start (docker start)
running → running      POST /start другой песочницы: текущая уходит в sleeping, новая запускается
running|sleeping → deleted   DELETE: контейнер удалён, запись manager удалена, папка хоста на месте
starting|error → deleted     DELETE до перехода в running
```

`POST /start` возвращает ответ, когда шлюз уже принимает соединения. `dev.state` при этом может быть `starting`: идёт `bun install` или подъём `next dev`.

`deleted` по REST больше не читается: следующий `GET` даёт 404. Папка `hostPath` не удаляется.

Состояние manager — файл `state.json` в `SANDBOX_STATE_DIR`. Наружу торчат только поля REST. Повреждённый файл manager не перезаписывает и не стартует: другой копии списка нет.

При каждом `start` manager сверяет контейнер с образом и настройками. Если они изменились или контейнер удалили вручную, он создаёт контейнер заново, даже если старый ещё работает: файлы проекта лежат на хосте и не теряются.

При каждом запуске и перезапуске задачи `dev` агент сначала выполняет `SANDBOX_SETUP_COMMAND`. Когда всё установлено, это доли секунды, зато чинится прерванная установка и `node_modules` из Windows с программами для другой системы. Ошибка установки переводит `dev.state` в `error`, если каталога `node_modules` нет. Если он есть, агент пишет об ошибке в лог и запускает `dev` с тем, что установлено. Лог остаётся в буфере задачи. Файл `.codesandbox/tasks.json` агент не читает.

## 9. REST manager

Базовый путь `/v1`. Успешные ответы ниже. Ошибки — объект `ManagerErrorBody` из раздела 6.

### `GET /v1/health`

Без ключа. `200` и `HealthResponse`:

```json
{ "ok": true, "protocolVersion": 1 }
```

### `POST /v1/sandboxes`

Создать запись, контейнер и bind mount. Если уже запущена другая песочница, она сначала засыпает.

Запрос `CreateSandboxRequest`. Все поля необязательны:

```json
{
  "title": "Demo",
  "templateId": "demo-next",
  "tags": ["demo"],
  "hostPath": "/absolute/host/path"
}
```

`templateId` только запоминается. Файлы из шаблона manager **не** копирует: содержимое — это уже лежащая на диске папка. `hostPath` без поля равен `SANDBOX_PROJECT_DIR`. Другой путь в MVP — 400 `host_path_not_allowed`. Пути нет на диске — 400 `host_path_missing`. Docker Desktop в Windows недостающую папку молча создаёт, поэтому, когда задан `SANDBOX_PROJECT_MOUNT`, тот же ответ даёт папка без `package.json`. Переменная не задана — 400 `project_dir_unset`.

`201` и `CreateSandboxResponse`:

```json
{
  "id": "sbx01234567",
  "status": "starting",
  "title": "Demo",
  "templateId": "demo-next",
  "hostPath": "/absolute/host/path",
  "containerName": "hive-sandbox-sbx01234567",
  "previewUrl": "http://sbx01234567.sbx.localhost:13500",
  "agentUrl": "ws://sbx01234567.sbx.localhost:13500/_agent",
  "createdAt": "2026-12-08T20:00:00.000Z"
}
```

`status` здесь `starting` или `running`. Токен этот метод не выдаёт: его выдаёт `start`.

### `GET /v1/sandboxes`

`200` и `ListSandboxesResponse`: `{ "sandboxes": [ SandboxState, ... ] }`. В MVP список короткий. Пустой список — `{ "sandboxes": [] }`.

### `GET /v1/sandboxes/:id`

`200` и один `SandboxState`. Неизвестный или `deleted` id — 404 `sandbox_not_found`. Id не по регулярке — 400 `invalid_id`.

```json
{
  "id": "sbx01234567",
  "status": "running",
  "title": "Demo",
  "templateId": "demo-next",
  "hostPath": "/absolute/host/path",
  "containerName": "hive-sandbox-sbx01234567",
  "previewUrl": "http://sbx01234567.sbx.localhost:13500",
  "agentUrl": "ws://sbx01234567.sbx.localhost:13500/_agent",
  "createdAt": "2026-12-08T20:00:00.000Z",
  "updatedAt": "2026-12-08T20:10:00.000Z",
  "lastActivityAt": "2026-12-08T20:10:00.000Z",
  "lastActiveConnections": 1,
  "limits": { "cpus": 1, "memoryMb": 2048, "diskMb": 3072, "diskLimitEnforced": true },
  "dev": { "taskId": "dev", "state": "running", "port": 3000 }
}
```

`updatedAt` — ISO-8601 последнего изменения записи manager: фаза, `dev`, лимиты, `lastActivityAt`, `lastActiveConnections`. Это не время правки файла в проекте.

`lastActiveConnections` — число из последнего принятого отчёта активности. До первого отчёта поле равно `null`. `lastActivityAt` — время этого отчёта, тоже `null`, пока отчёта не было.

`dev.state` совпадает с `TaskState` агента: `idle`, `starting`, `running`, `stopped`, `error`. Пока идёт `bun install` или `next dev` ещё не слушает порт, и `GET`, и `task.get` с id `dev` возвращают `starting`. Когда порт принял соединение — `running`. Ошибка установки — `error`.

### `POST /v1/sandboxes/:id/start`

Пробудить или подтвердить, что шлюз уже слушает, и выпустить токен. Тело может быть `{}`.

```json
{ "sessionLabel": "user_abc" }
```

Если запущена **другая** песочница, она засыпает, её id попадает в `sleptSandboxId`.

`200` и `StartSandboxResponse`:

```json
{
  "status": "running",
  "dev": { "taskId": "dev", "state": "starting", "port": 3000 },
  "sleptSandboxId": "sbx89abcdef",
  "session": {
    "provider": "hive_sandbox",
    "sandboxId": "sbx01234567",
    "agentUrl": "ws://sbx01234567.sbx.localhost:13500/_agent",
    "previewUrl": "http://sbx01234567.sbx.localhost:13500",
    "token": "hs1....",
    "tokenExpiresAt": "2026-12-08T21:00:00.000Z",
    "sessionLabel": "user_abc"
  }
}
```

`session` — это `HiveSandboxSession`. Его сервер Closelook отдаёт браузеру из tRPC `sandbox.start`. Браузер открывает `agentUrl?token=...`. Поле `provider` отличает сессию от объекта CodeSandbox на время, пока живы оба провайдера.

Повторный `start` уже работающей песочницы контейнер не пересоздаёт, если образ и настройки прежние, и выпускает новый токен.

### `POST /v1/sandboxes/:id/sleep`

`docker stop`. Тело пустое. `200`:

```json
{ "id": "sbx01234567", "status": "sleeping" }
```

Повторный вызов для уже спящей — тот же `200`.

### `DELETE /v1/sandboxes/:id`

`docker rm -f`, запись manager удаляется, `hostPath` не трогается. `200`:

```json
{ "id": "sbx01234567", "status": "deleted", "hostPathPreserved": true }
```

### `POST /v1/sandboxes/:id/activity`

Раздел 7. `200`:

```json
{
  "id": "sbx01234567",
  "lastActivityAt": "2026-12-08T20:15:00.000Z",
  "lastActiveConnections": 0,
  "status": "running"
}
```

Отчёт для песочницы не в `running` принимается и запоминает время, контейнер сам не будит.

### `POST /v1/sandboxes/:id/fork`

Тело `ForkSandboxRequest`: `{ "title"?: string, "tags"?: string[] }`. Весь MVP: **501**

```json
{
  "error": {
    "code": "not_implemented",
    "message": "fork is not available in the MVP",
    "reason": "not_implemented"
  }
}
```

### `POST /v1/sandboxes/from-git`

Тело `CreateSandboxFromGitRequest`:

```json
{ "repoUrl": "https://example.com/repo.git", "branch": "main" }
```

Весь MVP: **501** с тем же `reason`. Репозиторий не клонируется.

## 10. Протокол агента

Одно WebSocket-соединение. Один текстовый кадр — один JSON-объект. Пакеты JSON-RPC (массив) не поддерживаются. Бинарных кадров нет: архив идёт base64 внутри JSON, чтобы обе стороны типизировали канал целиком.

`id` запроса — строка. Числовой `id` — ошибка `-32600`.

Запрос:

```json
{ "jsonrpc": "2.0", "id": "1", "method": "fs.read", "params": { "path": "src/app/page.tsx" } }
```

Успех:

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "result": { "path": "src/app/page.tsx", "type": "text", "content": "export default function Page(){return null}\n" }
}
```

Ошибка:

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "error": {
    "code": -32004,
    "message": "Path escapes workspace",
    "data": { "reason": "forbidden_path", "path": "../etc/passwd" }
  }
}
```

Уведомление без `id`:

```json
{
  "jsonrpc": "2.0",
  "method": "fs.watch.event",
  "params": { "watchId": "w1", "type": "change", "paths": ["src/app/page.tsx"] }
}
```

`params` есть у каждого метода. Для `ping`, `git.status` и `task.setup` это `{}`.

Неизвестный метод — `-32601`. Метод разобран, но params не сходятся — `-32602` и `data.reason: "invalid_params"`. Кадр больше `SANDBOX_MAX_MESSAGE_BYTES` закрывает сокет кодом `1009`, без ответа JSON-RPC.

Запросы одного соединения агент начинает по порядку, и клиент может слать их, не дожидаясь ответов. Следующий запрос начинается, когда закончен предыдущий. Исключение — `exec.run`, `git.status`, `task.setup` и `task.restart`: они бывают долгими, и следующие запросы их конца не ждут, поэтому ответы могут прийти в другом порядке. Одновременно идут не больше 16 `exec.run` и `git.status`, остальные ждут своей очереди.

Когда ожидающие запросы занимают больше двух `SANDBOX_MAX_MESSAGE_BYTES` (64 МиБ по умолчанию), новый запрос получает `-32603` с текстом `Too many queued requests`. Клиент повторяет его после ответов на предыдущие.

Коды:

| `error.code` | `data.reason` | Смысл |
|---|---|---|
| `-32700` | — | JSON не разобран. `id` в ответе `null` |
| `-32600` | — | Это не запрос |
| `-32601` | — | Нет такого метода |
| `-32602` | `invalid_params` | Параметры |
| `-32603` | `internal` | Сбой агента |
| `-32001` | `unauthorized` | На сокете после апгрейда не используется: отказ бывает на close |
| `-32002` | `not_found` | Нет файла, сокета PTY, процесса |
| `-32003` | `already_exists` | `overwrite: false`, цель `rename` уже есть |
| `-32004` | `forbidden_path` | Путь вышел из `/workspace` |
| `-32005` | `not_a_file` | Ждали файл |
| `-32006` | `conflict` | Каталог не пуст, а `recursive` не задан |
| `-32007` | `not_a_directory` | Ждали каталог |
| `-32010` | `command_failed` | Ненулевой код или таймаут. В `data` есть `exitCode` и `output` |
| `-32011` | `task_not_found` | В MVP жива только задача `dev` |
| `-32012` | `not_implemented` | Зарезервирован |

Ненулевой `exec.run` — это ошибка `-32010`, не успешный result. Так `Provider.runCommand` может бросить исключение, и `SessionManager` считает команду неуспешной. `output` при этом содержит stdout и stderr вместе.

### 10.1. Пути

Все файловые методы принимают путь относительно проекта.

Нормализация:

1. `\` заменяется на `/`, повторные `/` схлопываются.
2. Снимается ведущий `./`.
3. Префикс `/workspace/` снимается. Голый `/workspace` — это корень.
4. Один ведущий `/` тоже снимается: `/src/a.tsx` и `src/a.tsx` — один файл. Так пишет sync engine после того, как сам срезает слэш, и так можно принять путь, если срез забудут.
5. Пустая строка, `.` и `./` — корень.
6. Сегмент `..` или абсолютный путь, который после нормализации не внутри корня, — `forbidden_path`. Симлинк, чья цель вне `/workspace`, — тоже `forbidden_path`.
7. Байт `0` в пути — `invalid_params`.

`fs.list` не прячет `node_modules`. Sync engine сам не заходит в исключённые имена. Если агент отфильтрует список, sync решит, что файлы удалены.

### 10.2. Файлы

`fs.read` → `FsFileContent`.

- `type: "text"` — строка UTF-8.
- `type: "binary"`, `encoding: "base64"` — если в первых `binarySniffBytes` (8192) есть байт `0x00`, либо расширение входит в `DEFAULT_BINARY_EXTENSIONS`.
- SVG остаётся текстом. CodeSandbox читает картинки, включая SVG, отдельной веткой `isImageFile`; здесь SVG — текст.
- Каталог вместо файла — `not_a_file`. Нет пути — `not_found`.

`fs.write`. Текст:

```json
{ "path": "src/app/page.tsx", "type": "text", "content": "export const x = 1\n", "overwrite": true }
```

Бинарные данные:

```json
{ "path": "public/a.png", "type": "binary", "encoding": "base64", "content": "iVBOR...", "overwrite": true }
```

`overwrite` не прислан — считается `true` (обёртка CodeSandbox пишет всегда). `false` и файл уже есть — `already_exists`. Родителей метод не создаёт: нет каталога — `not_found`. Результат `{ "ok": true }`.

`fs.stat` → `{ type, isSymlink, size, mtime, ctime, atime }`. Время — unix-миллисекунды, как поля `StatFileOutput`. Для симлинка `type` — тип цели, `isSymlink: true`. Висячий симлинк — `not_found`.

`fs.list` — один каталог, без рекурсии. Элемент: `{ name, type, isSymlink }`. Нет `.` и `..`. Порядок не гарантирован. Корень — `path: "./"`.

`fs.rename` — `{ oldPath, newPath }`. Цель уже есть — `already_exists`. Сменить в имени только регистр букв можно и в папке Windows. Можно переносить между каталогами внутри проекта.

`fs.copy` — `{ sourcePath, targetPath, recursive?, overwrite? }`. Источник-каталог без `recursive: true` даёт `conflict`. `overwrite` по умолчанию `false`. Если цель — сам источник под другим именем, каталог, в котором он лежит, или место внутри него, ответ — `conflict`; в папке Windows другое имя — это и другой регистр букв. С `overwrite: true` старая цель остаётся на месте, пока копия не готова.

`fs.remove` — `{ path, recursive? }`. Нет пути — успех `{ "ok": true }` (sync engine удаляет то, чего уже может не быть). Непустой каталог без `recursive: true` — `conflict`.

`fs.mkdir` — `{ path }`. Создаёт недостающих родителей. Уже существующий каталог — успех. На месте путь-файл — `not_a_directory`.

`fs.archive` — `{ path, excludes? }`. Без `excludes` берётся `DEFAULT_ARCHIVE_EXCLUDES` (тот же набор, что `EXCLUDED_SYNC_PATHS`: `node_modules`, `dist`, `build`, `.git`, `.next`, `static`, `out`, `.next-prod`, `.onlook`, `public/onlook-preload-script.js`).

Исключение срабатывает, если относительный путь равен токену, начинается с `токен/`, или любой сегмент пути равен токену. Поэтому `node_modules` прячет и вложенные каталоги.

Поток такой. Сначала уведомления `fs.archive.chunk` с тем же `id` запроса, по порядку `index` с нуля. В `data` — base64 очередного куска gzip, не длиннее `SANDBOX_ARCHIVE_CHUNK_BYTES` до кодирования. Затем result:

```json
{
  "transferId": "t1",
  "format": "tar",
  "encoding": "gzip",
  "byteLength": 1200,
  "sha256": "<hex sha256 склеенных байт gzip>",
  "chunkCount": 1
}
```

`sha256` считается по склеенным байтам gzip, не по tar внутри. Клиент склеивает куски, сверяет хеш и распаковывает tar.gz. `Provider.downloadFiles` из этого делает blob-URL и возвращает его в поле `url`. Sync engine этот метод для первичной загрузки **не** вызывает: он обходит `fs.list` и `fs.read`.

Кнопка скачивания в `sandbox/index.ts` сохраняет файл как `<имя>-<время>.zip`. Архив протокола — tar.gz, не zip. Как назвать файл и нужно ли перепаковывать, решает T9. До этого провайдер не должен отдавать gzip-байты под именем `.zip`.

`fs.watch` — `{ path, recursive?, excludes? }`. Агент всегда прячет `node_modules` и `.next`, даже если `excludes` не прислан: это нижняя граница опроса. Имена из `excludes` добавляются к ней. `fs.list` этот пол не применяет. Result `{ "watchId": "w1" }`.

Событие `fs.watch.event`:

- `add`, `change`, `remove` и массив `paths`;
- `rename` и кортеж `paths: [oldPath, newPath]`.

`HiveSandboxProvider` превращает `rename` в `WatchEvent` `{ type: "change", paths: [old, new] }`. Sync engine считает `change` из двух путей переименованием. События под `excludes`, а также под всегда скрытыми `node_modules` и `.next`, агент не шлёт.

`fs.unwatch` — `{ watchId }`. Неизвестный id — `not_found`.

Опрос при `SANDBOX_WATCH_POLLING=true` обязан заметить запись, сделанную внутри контейнера, не позже чем за два интервала. Запись с хоста Windows может прийти позже: это ограничение Docker Desktop, для сценария правки из редактора запись идёт из агента.

### 10.3. Команды

`exec.run` — `{ command, cwd?, timeoutMs? }`. `command` — строка для `sh -lc`, не массив argv. Так уже ходят `git commit -m ...` и `cmd 2>/dev/null || true`. `cwd` по умолчанию — корень проекта и подчиняется тем же правилам пути. `timeoutMs` по умолчанию `SANDBOX_EXEC_TIMEOUT_MS`.

Успех, код 0: `{ "output": "...", "exitCode": 0 }`. Иной код или таймаут — ошибка `-32010`, в `data.output` тот же смешанный вывод, в `data.exitCode` код (для таймаута `124`).

Обычный выход оболочки **не** убивает её группу процессов. `nohup server &` и `sleep &` остаются работать, а `exec.run` всё равно возвращается: он ждёт событие `exit` оболочки, а не закрытия унаследованных труб. Таймаут и `exec.kill` посылают сигнал группе, которую агент запомнил при `detached`-запуске, даже если лидер уже исчез. После того как лидер завершился, повторный сигнал в ту же группу не шлётся: номер процесса могли отдать кому-то другому.

`exec.open` после завершения фоновой команды возвращает накопленный вывод. Запись о ней живёт, пока клиент не вызовет `exec.kill` или пока новая команда не вытеснит самую старую уже завершённую запись сверх предела одновременно живых процессов.

`exec.spawn` — `{ command, name?, cwd? }`. Result `{ processId, command, name? }`. Вывод — уведомления `exec.output` `{ processId, data }`. `exec.open` возвращает накопленный вывод строкой. `exec.restart` и `exec.kill` возвращают `{ "ok": true }`.

### 10.4. Задача dev

В MVP одна задача, id `dev`. Другой id — `task_not_found`.

`task.get` → `{ id, name, command, state }`. `state` — тот же `TaskState`, что и `dev.state` у manager: `idle`, `starting`, `running`, `stopped`, `error`. Пока выполняется `bun install` и пока процесс `dev` ещё не слушает порт, `task.get` возвращает `starting`. `command` — фактическая строка `SANDBOX_DEV_COMMAND`, даже в `starting`, когда процесс ещё не запущен.

`task.open` → `{ output }` — хвост лога не длиннее `SANDBOX_TASK_LOG_BYTES`, чтобы панель сервера после переподключения показала историю. Дальше идут уведомления `task.output` `{ id, data }`. Куски могут содержать ANSI.

`task.run`, `task.restart`, `task.stop` → `{ "ok": true }`. `restart` — то, что вызывает кнопка перезапуска dev-сервера.

`task.setup` с `params: {}` выполняет `SANDBOX_SETUP_COMMAND` и ждёт конца. Result `{ output, exitCode }`. Ненулевой код здесь остаётся в result, а не в ошибке JSON-RPC: `Provider.setup` у CodeSandbox либо дожидается успеха, либо бросает. Провайдер бросает, если `exitCode !== 0`. Автозапуск при старте контейнера этот метод не заменяет: агент и так ставит зависимости перед каждым запуском `dev`.

### 10.5. Терминал

`pty.create` `{ cols?, rows? }` → `{ id, name }`. Имя по умолчанию `terminal`. Оболочка — интерактивный `bash`, если он есть, иначе `sh`. Каталог — `/workspace`. `TERM=xterm-256color`.

`pty.open` → `{ output }` текущий буфер и подписка на `pty.output` `{ id, data }`.

`pty.write` `{ id, data, cols?, rows? }` — байты с клавиатуры xterm, как есть.

`pty.resize` `{ id, cols, rows }`. В абстрактном `ProviderTerminal` метода `resize` нет. UI в `terminal.ts` вызывает его, только если свойство есть. Класс терминала hive это свойство имеет.

`pty.run` `{ id, data, cols?, rows? }` дописывает перевод строки, если его нет, и не ждёт завершения. Текущий UI его не вызывает, метод есть у `ProviderTerminal`.

`pty.kill` закрывает сессию.

Терминал переживает обрыв соединения: клиент снова открывает его через `pty.open` по тому же `id`. Одновременно есть не больше восьми терминалов. Если места нет, `pty.create` закрывает тот, которым дольше всего не пользуется ни одно открытое соединение. Если заняты все, ответ — `conflict`.

### 10.6. Git и ping

`git.status` с `params: {}` → `{ "changedFiles": ["src/app/page.tsx"] }`. Пути относительные. Нет каталога `.git` — `{ "changedFiles": [] }`, без ошибки. Иначе разбор `git status --porcelain`: изменённые, добавленные, удалённые и неотслеживаемые пути. Каталоги неотслеживаемого дерева перечисляются файлами.

`ping` → `{ "pong": true }`. Это и есть пульс протокола. Любой принятый запрос и любой открытый сокет также обновляют активность, которую агент сообщает manager.

## 11. Соответствие `Provider`

Источник интерфейса — `packages/code-provider/src/types.ts`. Реализация CodeSandbox — `packages/code-provider/src/providers/codesandbox/index.ts`. Машинный индекс тех же строк — `PROVIDER_OPERATION_MAP`.

Колонка «Кто вызывает» — то, что есть в коде сейчас. «Объём» `mvp` значит, что метод реализуется в T4–T6 и T9. `later` значит 501 до отдельной задачи.

Файловые вызовы редактора в основном идут так: UI пишет в локальную `CodeFileSystem`, sync engine толкает изменение в `Provider`. Прямые вызовы `Provider` перечислены отдельно.

| Операция | Куда | Метод контракта | Кто вызывает сейчас | Объём |
|---|---|---|---|---|
| `writeFile` | агент | `fs.write` | sync engine (push), `preload-script.ts`, `publish/manager.ts`, локальный импорт | mvp |
| `renameFile` | агент | `fs.rename` | sync engine, локальное переименование | mvp |
| `statFile` | агент | `fs.stat` | sync engine на событии watch; `publish/manager.ts` | mvp |
| `deleteFiles` | агент | `fs.remove` | sync engine; `publish/manager.ts` | mvp |
| `listFiles` | агент | `fs.list` | sync engine (обход и дочитывание каталога), `pages/helper.ts`, поиск layout в preload, publish | mvp |
| `readFile` | агент | `fs.read` | первичная синхронизация по файлу, pages, preload, publish | mvp |
| `downloadFiles` | агент | `fs.archive` + `fs.archive.chunk` | кнопка скачивания в `sandbox/index.ts` → хлебные крошки проекта. Первичная синхронизация этот метод не вызывает | mvp |
| `copyFiles` | агент | `fs.copy` | только `publish/manager.ts` | mvp как метод; публикация — later |
| `createDirectory` | агент | `fs.mkdir` | sync engine, preload (`public/`) | mvp |
| `watchFiles` | агент | `fs.watch`, `fs.unwatch`, событие `fs.watch.event` | sync engine, `path: "./"`, `recursive: true`, excludes = `EXCLUDED_SYNC_PATHS` | mvp |
| `ProviderFileWatcher.stop` | агент | `fs.unwatch` | остановка sync | mvp |
| `createTerminal` | агент | `pty.create`, `pty.open`, `pty.write`, `pty.kill`, `pty.output` | `terminal.ts`, сессия с id `terminal` | mvp |
| `ProviderTerminal.run` | агент | `pty.run` | в UI не найден | mvp |
| `resize` у терминала | агент | `pty.resize` | `terminal.ts` смотрит `'resize' in terminal`. У класса CodeSandbox свойства нет | mvp для hive |
| `getTask` | агент | `task.get` и дальше `open` / `run` / `restart` / `stop` / `task.output` | только id `dev`: перезапуск, чтение логов, панель server | mvp |
| `runCommand` | агент | `exec.run` | `SessionManager.ping` и `runCommand`, `GitManager` (`git init`, config, add, commit, restore, log), publish, инструменты ИИ | mvp; ИИ не проверяется |
| `runBackgroundCommand` | агент | `exec.spawn`, `exec.open`, `exec.restart`, `exec.kill`, `exec.output` | вызовов снаружи классов провайдера нет | mvp |
| `gitStatus` | агент | `git.status` | `GitManager.getStatus` | mvp |
| `createSession` | manager | `POST /start` | tRPC `sandbox.start`. Браузер получает `HiveSandboxSession` | mvp |
| `initialize` | оба | сервер: `POST /start` (у CodeSandbox это `sandboxes.resume`); браузер: WebSocket | `createCodeProviderClient` | mvp |
| `setup` | агент | `task.setup` | RPC вызывает только локальный импорт. Перед каждым запуском `dev` агент выполняет ту же команду сам | mvp |
| `reload` | агент | `task.restart` для `dev` | вызовов нет. UI зовёт `getTask('dev').restart()` | mvp |
| `reconnect` | локально в провайдере | нового RPC нет | `SessionManager.reconnect`. У CodeSandbox метод пустой | mvp |
| `ping` | агент | `ping` | `Provider.ping` снаружи не вызывается. `SessionManager.ping` делает `runCommand('echo "ping"')` | mvp |
| `createProject` | manager | `POST /v1/sandboxes` | tRPC `sandbox.create`. Те же `createProject` зовут форк, ветка и шаблоны, подставляя чужой id как template | mvp. Подстановка чужого id как форк — later |
| `createProjectFromGit` | manager | `POST /from-git` → 501 | `sandbox.createFromGitHub`, импорт GitHub | later |
| `pauseProject` | manager | `POST /sleep` | tRPC `sandbox.hibernate`. Вызова из UI не найдено | mvp |
| `stopProject` | manager | `DELETE` | tRPC `sandbox.delete`. Вызова из UI не найдено | mvp |
| `listProjects` | manager | `GET /v1/sandboxes` | tRPC `sandbox.list`. Ответ провайдера обязан быть `{ projects: [...] }`, см. расхождение 2 | mvp |
| `destroy` | локально | закрыть WebSocket и watcher | `sandbox.start` после выдачи сессии, `finally` у hibernate/delete, `SessionManager.clear`, publish | mvp |
| форк | manager | `POST /fork` → 501 | не метод `Provider`. Сегодня это `createProject({ source: 'template', id: <исходная песочница> })` из `sandbox.fork`, `project/fork.ts`, `branch.ts`, пустого проекта, шаблонов, локального импорта | later |

`initialize` на сервере у CodeSandbox делает `sdk.sandboxes.resume`, и только потом `createSession` делает `createBrowserSession`. Один `POST /start` закрывает оба шага.

`HiveSandboxProvider.listProjects` возвращает:

```ts
{
  projects: sandboxes.map((sandbox) => ({
    id: sandbox.id,
    name: sandbox.title,
    createdAt: sandbox.createdAt,
    updatedAt: sandbox.updatedAt,
  })),
}
```

Тип этого объекта в контракте — `ProviderProjectList`. Абстрактный `ListProjectsOutput` пустой, но роутер проверяет `'projects' in res` и фильтрует по доступным пользователю id. Поле нужно, иначе список станет пустым.

Цепочка открытия проекта, которую T9 повторяет без смены sync engine:

1. tRPC `sandbox.start` → `POST /start` → `HiveSandboxSession`.
2. Браузер открывает WebSocket.
3. Sync engine вызывает `watchFiles('./')`, затем обходит дерево через `listFiles` и скачивает каждый файл через `readFile`.
4. Локальная правка уходит в `writeFile` с `overwrite: true`.
5. Событие watch приходит обратно. Sync engine сверяет хеш и не записывает эхо.
6. Панель server делает `getTask({ id: 'dev' })`, `open()` для истории и `onOutput` для хвоста.
7. Вкладка терминала делает `createTerminal`, `open`, `write`, и `resize`, если метод есть.

## 12. Расхождения с документом

Дизайн цитируется по состоянию на 2026-12-08. Ниже то, что в коде Closelook или в этом контракте не совпало с текстом дизайна. Контракт эти места не замалчивает.

1. **Удаление проекта не трогает песочницу.** `project.delete` удаляет строки в базе и провайдер не вызывает. `sandbox.delete` вызывает `stopProject`, у CodeSandbox это `sandboxes.shutdown`: песочница остаётся и снова открывается через `resume`. Вызова `sandbox.delete` и `sandbox.hibernate` из UI нет. Диаграмма дизайна и D17 описывают удаление контейнера при удалении проекта. Контракт разделяет операции: `sleep` = `docker stop` и запись жива, `DELETE` = контейнер и запись сняты, папка жива. Подключить `project.delete` к `DELETE` — отдельная работа T8/T9, сейчас этого провода нет. `stopProject` для hive отображается на `DELETE`, и это сильнее, чем `shutdown` CodeSandbox: повторный `start` после `DELETE` получит 404.

2. **`ListProjectsOutput` пустой, а роутер читает `projects`.** `listProjects` в типе не объявляет полей. `CodesandboxProvider` возвращает `{ projects }`, `sandbox.ts` оставляет только id, доступные пользователю. Контракт требует тот же `{ projects }` от hive-провайдера.

3. **`CreateSessionOutput` пустой.** Фактически браузер получает сессию CodeSandbox (`SandboxBrowserSession`), потому что `CodesandboxCreateSessionOutput` её расширяет. Для hive tRPC `sandbox.start` возвращает `HiveSandboxSession`. Менять роутер — задача T9, не T1.

4. **Форк — это `createProject`, а не отдельный метод.** `sandbox.fork`, форк проекта и создание ветки вызывают `CodesandboxProvider.createProject` с `source: 'template'` и id исходной песочницы. Отдельного fork в `Provider` нет. Дизайн в разделе 5.1 рисует операцию `fork` и относит её на «позже», а в тексте про ветки говорит, что кнопка в MVP не используется. Контракт оставляет `POST /fork` с ответом 501. Создание демо-проекта идёт через `POST /v1/sandboxes` и bind mount, без копирования шаблона CodeSandbox. T9 не должен проводить сегодняшние вызовы форка через этот create: он не копирует папку, а подключает ту же `SANDBOX_PROJECT_DIR`. Пока форка нет, эти места остаются на CodeSandbox либо получают явную ошибку.

5. **Первичная синхронизация не скачивает архив. Кнопка скачивания ждёт zip.** Дизайн в 5.2 хочет `fs.archive` для первой выгрузки. `sync-engine.ts` обходит каталоги `listFiles` и читает файлы по одному. `downloadFiles` используется только кнопкой «скачать проект» (`SandboxManager.downloadFiles`) и у CodeSandbox возвращает URL. Имя файла UI задаёт как `.zip`. Протокол отдаёт tar.gz. T9 выбирает одно: переименовать скачивание в `.tar.gz` или собрать zip на стороне провайдера. До этого выбора байты gzip не отдаются под расширением `.zip`. Перевод sync engine на архив — отдельная правка вызывающего кода, не обязательная часть T9.

6. **Архив в v1 — куски base64 в JSON, не бинарные кадры.** Набросок в разделе 5.3 говорит «tar.gz потоком». Поток сохранён как последовательность `fs.archive.chunk`, но кадры текстовые, чтобы типы описывали весь канал.

7. **`overwrite` до агента CodeSandbox не доходит.** `write-file.ts` не передаёт флаг в SDK, хотя SDK умеет `overwrite`. Все найденные вызовы передают `overwrite: true`. Агент hive флаг уважает. Пропущенное поле значит `true`.

8. **Пульса по таймеру в клиенте нет.** Дизайн описывает keep-alive, пока вкладка открыта. `keepActiveWhileConnected` есть только у SDK CodeSandbox. `SessionManager.ping` вызывается из `reconnect` при возврате на вкладку, а не по интервалу. Для hive активность — это открытый WebSocket: агент сам сообщает manager. Отдельный таймер в редакторе не требуется.

9. **`Provider.reconnect` пустой, `Provider.ping` никто не вызывает, `Provider.reload` никто не вызывает.** `reconnect` у CodeSandbox — комментарий TODO. `SessionManager` после него всё равно проверяет связь через `runCommand` и при неудаче поднимает сессию заново. `reload` дублирует `task.restart`. Контракт эти методы задаёт, вызывающий код не меняет.

10. **`resize` у терминала.** Абстрактный класс и SDK 1.1.6 метода не имеют. `terminal.ts` проверяет наличие свойства и вызывает его. У hive-терминала свойство есть, у CodeSandbox поведение не меняется.

11. **`gitStatus` и `Object.keys`.** Тип `GitStatusOutput.changedFiles` — `string[]`, и провайдер CodeSandbox кладёт туда `status.changedFiles` как есть. `GitManager.getStatus` делает `Object.keys(...)`. Для массива это индексы `"0"`, `"1"`. В том же пакете `@codesandbox/sdk@1.1.6` REST-тип `GitChangedFiles` — словарь, а `client.git.status()` типизирован типом pitcher-protocol, который в опубликованные `.d.ts` не вложен. Контракт фиксирует массив путей. При подключении hive метод `GitManager.getStatus` нужно перестать прогонять через `Object.keys`, иначе список файлов будет индексами. Это правка вызывающего кода, её место в T9, не в T1.

12. **`GitManager.init` делает `git init`, если нет `.git`.** Дизайн (D16, R4) говорит, что коммитит человек, а сервис git-операции для демо не выполняет. Клиент при открытии проекта всё равно инициализирует репозиторий и умеет коммитить через `exec.run`. Агент эти команды выполняет: они уже есть в редакторе. Отключать их контракт не требует.

13. **Адрес превью сейчас кодирует порт 3000.** `getSandboxPreviewUrl` строит `https://<id>-<port>.csb.app`. `extractCsbPort` ищет именно этот вид. У hive порт в пути хоста — порт шлюза, порт 3000 снаружи не виден, регулярка `extractCsbPort` адрес не разберёт. Единый построитель — задача T8. До неё CodeSandbox-адреса не трогаются.

14. **Одна папка на все create.** Дизайн задаёт одну `SANDBOX_PROJECT_DIR`. Контракт разрешает в create только этот путь. Две записи manager могут смотреть на одну папку; запущен контейнер всё равно один. Отдельной папки на проект в MVP нет.

15. **Manager слушает не только `127.0.0.1` внутри своего контейнера.** Дизайн говорит «слушает только локальный адрес». Буквально это лишает агента способа сообщить активность: `127.0.0.1` внутри песочницы — это она сама. Контракт публикует порт на хосте строго на `127.0.0.1` и разрешает процессу слушать `0.0.0.0` в своём сетевом пространстве. Служебный ключ в контейнер песочницы не кладётся. Агент подписывает активность секретом сессии.

16. **`addSetupTask` пишет `.codesandbox/tasks.json`, но никто её не вызывает.** Дизайн говорит, что файл не используется и задачу `dev` описывает агент. Так и есть: агент берёт `SANDBOX_DEV_COMMAND`. Мёртвая функция остаётся до отдельной зачистки.

17. **Заглушка `apps/web/server` и `forward/editor.ts`.** Сервер в `apps/web/server` отвечает строками `hi ...` и не ходит в CodeSandbox. `editorForwardRouter` в корневой tRPC-роутер клиента не подключён. Контракт их не покрывает.

18. **Срок токена и секрет на песочницу в дизайне не заданы.** Контракт выбирает 3600 секунд, HMAC `hs1`, отдельный секрет на контейнер. Это решение T1, его можно поменять до T4/T6, сдвинув константы пакета.

## 13. Открытые вопросы

Не блокируют T3–T9: значения по умолчанию уже выбраны.

1. **R1, лимит диска.** Поддерживает ли Docker Desktop на машине Дени лимит 3 ГБ? Ответ: нет. Docker Desktop 4.94 с overlay2 отвечает `--storage-opt is supported only for overlay over xfs with 'pquota' mount option` (проверено 2026-12-22). Manager пробует лимит, пишет предупреждение в лог и показывает занятое место в `limits.diskUsedMb`.
2. **R2, домен после MVP.** Шаблон `SANDBOX_PREVIEW_BASE_URL` уже позволяет убрать `{port}` и поставить `https`. Домен не выбирается.
3. **R3, путь демо.** `SANDBOX_PROJECT_DIR` без значения по умолчанию. Пример `C:\DITT\closelook-demo` в контракт не зашит. Папка внутри WSL2 для опроса файлов надёжнее, это по-прежнему совет, не настройка.
4. **R4, коммиты.** Контракт не добавляет автокоммиты сервиса. Клиент по-прежнему может сделать `git init` при открытии (расхождение 12). Нужно ли в T9 это отключить для hive — вопрос к Дени, на протокол не влияет.
5. **R5, порты 13500 и 13600.** С портами Closelook `3100`, `8083`, `55320–55329` они не совпадают. Свободны ли они на ноутбуке, контракт не проверяет: оба порта меняются переменными.
6. **Сон через активность агента.** Дизайн не описывает канал «агент → manager». Контракт выбрал подписанный `POST /activity` и публикацию порта manager только на `127.0.0.1` хоста. Если нужен буквальный bind процесса на `127.0.0.1` и внутри контейнера, канал активности придётся заменить.
7. **`stopProject` → `DELETE`.** После такого вызова песочницу нельзя разбудить, в отличие от `shutdown` CodeSandbox. UI этот метод сейчас не вызывает. Если ожидается поведение «остановить, но потом открыть», для этого уже есть `sleep`.
8. **`GitManager.getStatus` и `Object.keys`.** Чинить в T9 вместе с провайдером или оставить до отдельного бага — на типы агента не влияет, на список файлов в UI влияет.
9. **Архив и форк, которые T9 обязан закрыть.** Архив протокола — tar.gz, а UI сохраняет скачивание как `.zip` (расхождение 5). Форк сегодня идёт через `createProject`, а `POST /v1/sandboxes` папку не копирует (расхождение 4). Оба места решаются в T9, не молчаливой подстановкой create или сменой расширения.

## 14. Обязательно до нескольких пользователей или деплоя

В MVP этого нет, и код сейчас не пишется. Доступ другим людям и выкладка на сервер без этих пунктов не начинаются.

1. **Проверка `Origin` на `/_agent`.** Апгрейд WebSocket принимается только с origin редактора. Иначе страница на превью, открытая у пользователя, может сама подключиться к агенту, если токен утёк в тот же браузер.
2. **Закрытие сокета при `exp`.** Сейчас открытое соединение живёт после срока токена. До нескольких пользователей агент закрывает сокет, когда `exp` прошёл, и клиент берёт новый токен через `start`.
3. **Проверка `exp - iat <= TTL`.** Помимо `exp` в будущем и `iat` не из будущего, агент отвергает токен, у которого срок длиннее `SANDBOX_SESSION_TTL_SECONDS` плюс допуск часов. Иначе секрет, оказавшийся у процесса в контейнере, подписывает токен на годы.
4. **Отзыв токена.** `sleep`, `DELETE`, смена секрета и явный отзыв делают уже выпущенные токены недействительными, а не только дожидаются `exp`.
5. **Агент и код проекта — один пользователь.** `SANDBOX_SESSION_SECRET` в окружении процессов уже не виден: точка входа передаёт его агенту через stdin, файлы агента принадлежат root, а стартует он вне `/workspace`, чтобы не подхватить `.env` и `bunfig.toml` проекта. Процессы `docker exec` получают окружение контейнера от Docker, поэтому секрет в них виден, пока они работают. И пользователь общий: код проекта может остановить агента и изменить файлы в домашнем каталоге, например `~/.bunfig.toml`, который Bun прочитает при следующем запуске. До других пользователей агенту нужен отдельный пользователь, либо проверка токена не секретом из контейнера.
