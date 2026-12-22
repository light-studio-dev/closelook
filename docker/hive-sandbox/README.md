# Базовый образ hive-sandbox

Образ `hive-sandbox-base` — контейнер песочницы. Внутри Node.js 22.23.5, Bun 1.3.1, git и агент `/opt/hive-sandbox/agent/agent.js`. Агент слушает порт шлюза (по умолчанию 13500): `/_agent` — WebSocket файлов, команд, задачи `dev` и терминала, остальные пути — превью `next dev` с порта 3000, включая WebSocket HMR.

Пока в контейнер не переданы `SANDBOX_ID` и `SANDBOX_SESSION_SECRET`, агент пишет об этом и остаётся в простое. Контейнер не завершается, в него по-прежнему можно войти через `docker exec`. Manager (следующая задача) задаёт обе переменные при запуске.

Пользователь — `sandbox`, uid 1000, не root. Точка входа отказывается стартовать, если процесс всё же запущен от root. Файлы агента принадлежат root: код проекта их не изменит.

Процесс 1 — `tini` из образа, поэтому `--init` не нужен и не должен использоваться. Окружение процесса 1 читает любой процесс того же пользователя, то есть и код проекта. Точка входа убирает оттуда `SANDBOX_SESSION_SECRET` и передаёт его агенту через stdin, а `--init` сохранил бы копию.

`/workspace` в образе пустой. Папку проекта подключают bind mount при запуске, в образ она не копируется. Демо-сайт для проверки — `templates/demo-next`. `docker.sock` в образ не входит и скрипты запуска его не монтируют.

`node` в этом образе — отдельный Node.js, не ссылка на Bun. Официальный образ `oven/bun` подменяет `node` самим Bun; для песочницы нужны оба.

База — `debian:bookworm-slim`, закреплённый по digest. `curl` и `unzip` ставятся только на стадии скачивания Node и Bun и в итоговый образ не попадают. Если uid или gid 1000 уже заняты, сборка останавливается и пишет, кем занят номер. На этой базе Debian их нет.

В окружении включены `WATCHPACK_POLLING=1000` и `CHOKIDAR_USEPOLLING=true`: bind mount с Windows не отдаёт события inotify. Число — интервал в миллисекундах, а `true` означало бы пять секунд. Контракт и так велит агенту выставить их процессу `dev`. Turbopack в Next.js 16.0.7 правок не видит и с опросом, поэтому демо-сайт запускает `next dev --webpack`.

## Что делает запуск

`run.ps1` (Windows) и `run.sh` (Linux, macOS, WSL) собирают образ и стартуют контейнер `hive-sandbox-demo`:

- `--cpus=1`
- `--memory=2g` и `--memory-swap=2g` (дополнительного swap нет)
- `--security-opt no-new-privileges:true`, без `--privileged`
- один bind mount: `SANDBOX_PROJECT_DIR` → `/workspace`
- `--storage-opt size=3G`, если демон его принимает

`run.sh` и `run.ps1` публикуют шлюз на `127.0.0.1` (по умолчанию порт 13500). `next dev` слушает порт 3000 только внутри контейнера. Порты Closelook 3100, 8083 и 55320–55329 скрипт публиковать отказывается. Если заданы `SANDBOX_ID` и `SANDBOX_SESSION_SECRET`, агент сам ставит зависимости и запускает `bun run dev`. `bun install` идёт перед каждым запуском: так чинится и прерванная установка, и `node_modules` из Windows, а если всё на месте, это доли секунды. Без них процесс остаётся в простое, чтобы `docker exec` работал до manager. `SANDBOX_PREVIEW_HOST`, если его не передали, становится `<id>.sbx.localhost`. Пустой `SANDBOX_MANAGER_INTERNAL_URL` отключает отчёт активности, пока контейнера manager нет.

Лимит `size=3G`, когда он реально включён, относится к записываемому слою контейнера (кэш Bun в домашнем каталоге), а не к папке проекта. `node_modules` и `.next` лежат на bind mount, то есть на диске хоста. Если демон отклоняет `--storage-opt`, скрипт пишет об этом и стартует контейнер без лимита. Если повторный запуск без лимита не удался, скрипт печатает ошибку и завершается с ненулевым кодом. Если демон флаг принимает, но `df /` показывает корень больше 3 ГиБ плюс 64 МиБ, скрипт пишет, что квоты нет. Порог в 4 ГиБ больше не используется: диск чуть больше 3 ГиБ не считается уложившимся. Отказ или пустая квота сами по себе запуск не блокируют — так задано в контракте.

После старта скрипт печатает `du -sh /workspace`. Это размер папки проекта, включая `node_modules`. К квоте слоя контейнера эта цифра не относится.

Перед сборкой `run.sh` и `run.ps1` собирают агент командой `bun run bundle` в `packages/hive-sandbox-agent` и кладут один файл `docker/hive-sandbox/agent.js`. Этот файл в git не входит: его порождает сборка. Нужен Bun и установленные зависимости репозитория (`bun install`), иначе импорт контракта не резолвится.

Путь с запятой или кавычкой допустим: `run.sh` передаёт поле `src` в `--mount` одним CSV-полем в кавычках, а `run.ps1` подключает папку через `--volume`, где запятая ничего не значит. Перевод строки в пути скрипт отвергает.

Имена образа и контейнера обязаны начинаться с `hive-sandbox-`. Чужие контейнеры скрипт не останавливает и не удаляет. `docker system prune` не используется.

## Windows, Docker Desktop

Нужен PowerShell. Политика выполнения может запретить скрипт — тогда запуск через `-ExecutionPolicy Bypass`, как ниже. Папка назначения не должна уже существовать: иначе PowerShell вложит каталог `demo-next` внутрь неё.

```powershell
New-Item -ItemType Directory -Force C:\DITT | Out-Null
Copy-Item -Recurse -Force .\templates\demo-next C:\DITT\closelook-demo
$env:SANDBOX_PROJECT_DIR = "C:\DITT\closelook-demo"
powershell -ExecutionPolicy Bypass -File .\docker\hive-sandbox\run.ps1
```

`C:\DITT\closelook-demo` — пример из проектного документа, не значение по умолчанию. Контракт берёт путь из `SANDBOX_PROJECT_DIR`. Для наблюдения за файлами с Windows надёжнее папка внутри WSL2.

Проверка:

```powershell
docker exec hive-sandbox-demo ls /workspace
docker exec hive-sandbox-demo whoami
docker exec hive-sandbox-demo node --version
docker exec hive-sandbox-demo bun --version
docker inspect hive-sandbox-demo --format "user={{.Config.User}} privileged={{.HostConfig.Privileged}} security={{json .HostConfig.SecurityOpt}} cpus={{.HostConfig.NanoCpus}} memory={{.HostConfig.Memory}} swap={{.HostConfig.MemorySwap}}"
docker inspect hive-sandbox-demo --format "{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}"
```

Ожидание: `whoami` печатает `sandbox`, в `/workspace` видны файлы демо-сайта, `bun --version` — `1.3.1`, страница отвечает 200 и содержит текст главной. В списке монтирований нет `docker.sock`. `privileged` — `false`. `NanoCpus` — `1000000000` (1 CPU). `Memory` и `MemorySwap` — по 2147483648 (2 ГБ).

Первый `bun install` и первый подъём `next dev` на 1 CPU занимают минуты. Лог задачи `dev` читается через `task.open` после переподключения. С заданными `SANDBOX_ID` и `SANDBOX_SESSION_SECRET` страница открывается по `http://<id>.sbx.localhost:13500` без промежуточной страницы. Пока dev-порт не слушает, шлюз отвечает 502 `dev server is not ready`. Без секрета агент простаивает, и `docker exec` работает как раньше.

Остановить только этот контейнер:

```powershell
docker rm -f hive-sandbox-demo
```

`bun install` пишет `node_modules` в подключённую папку. Это ожидаемо: зависимости остаются на диске после остановки контейнера.

## Linux, macOS, WSL

```sh
cp -a templates/demo-next /tmp/closelook-demo
export SANDBOX_PROJECT_DIR=/tmp/closelook-demo
./docker/hive-sandbox/run.sh
```

Дальше те же `docker exec`, что в разделе про Windows. Команды внутри контейнера не зависят от хоста.

Не подключайте сам каталог `templates/demo-next` из клона, если не хотите, чтобы `node_modules` появился в рабочем дереве репозитория. Для проверки достаточно копии.

## Открытые вопросы

1. **Лимит диска на Docker Desktop.** Принимает ли демон Дени `--storage-opt size=3G`, и превращается ли это в квоту? На демоне этой проверки (Docker 29.1.3, overlayfs) флаг записался в контейнер, а `df /` показал весь диск машины, не 3 ГиБ. Скрипт после старта печатает ещё и `du -sh /workspace`. Даже настоящая квота не ограничивает bind mount: `node_modules` растёт на диске хоста. Жёсткий предел папки проекта этим флагом не ставится.
2. **Версия Node.** Контракт фиксирует Bun 1.3.1 и не называет версию Node. Здесь стоит Node.js 22.23.5, одна линейка с `@types/node` демо-сайта. Нужна ли другая мажорная версия?
3. **uid 1000.** Пользователь контейнера — `sandbox` с uid 1000. На Docker Desktop папка Windows обычно доступна на запись всем. Если у папки Дени окажутся права только для другого пользователя, `bun install` не создаст `node_modules`.
4. **Каталог агента.** Агент лежит в `/opt/hive-sandbox/agent/agent.js`. Контракт этот путь не фиксирует. Команда контейнера по умолчанию — этот файл, а не `sleep infinity`.
5. **Сборка нативных модулей.** В образе нет python3 и компилятора. Демо-сайту они не нужны. Если шаблон получит зависимость с node-gyp, базовый образ придётся расширить.
