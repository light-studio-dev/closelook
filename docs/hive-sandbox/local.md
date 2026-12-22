# Песочница на своём компьютере

Как запустить, остановить и посмотреть hive-sandbox локально. Нужны Docker Desktop и Bun. Все команды — из корня репозитория.

## Первый раз

1. Выберите папку для сайта и скопируйте в неё содержимое `templates/demo-next`, например в `C:\DITT\closelook-demo`. Правки из редактора попадают прямо в эту папку.
2. Добавьте в `apps/web/client/.env` две строки. Путь пишите с обычными слешами:

   ```sh
   SANDBOX_PROJECT_DIR=C:/DITT/closelook-demo
   SANDBOX_SERVICE_KEY=<любая длинная случайная строка>
   ```

   Ключ можно не придумывать: без него `bun sandbox:up` остановится и напечатает готовую строку.

## Запуск и остановка

```sh
bun sandbox:up
```

```sh
bun sandbox:down
```

`sandbox:up` проверяет настройки, Docker и порты, собирает образы (в первый раз это несколько минут) и запускает manager. Песочницу manager создаёт сам, когда Closelook открывает проект. Команду можно повторять: после обновления кода или настроек она пересоздаст manager, а песочница обновится, когда вы снова откроете проект.

`sandbox:down` останавливает manager и песочницу. Папка сайта и список песочниц остаются.

После перезагрузки компьютера manager поднимается вместе с Docker Desktop, если его не остановили командой `sandbox:down`.

## Что появляется в Docker

| Имя | Что это | Порт на компьютере |
|---|---|---|
| контейнер `hive-sandbox-manager` | manager | `127.0.0.1:13600` |
| контейнер `hive-sandbox-sbx…` | песочница, в имени её id. Работает не больше одной | `127.0.0.1:13500`, только пока не спит |
| сеть `hive-sandbox-net` | связь manager и песочницы | нет |
| том `hive-sandbox-state` | список песочниц | нет |
| образы `hive-sandbox-base`, `hive-sandbox-manager` | из них создаются контейнеры | нет |

Порты Closelook `3100`, `8083` и `55320–55329` не используются. Другие контейнеры, тома и сети команды не трогают.

## Логи

```sh
docker logs -f hive-sandbox-manager
```

```sh
docker ps -a --filter name=hive-sandbox-
```

Вторая команда показывает имена контейнеров, в том числе песочницы. Её лог: `docker logs hive-sandbox-<id>`. Вывод самого сайта (`next dev`) виден в редакторе, на вкладке `server`.

## Если порт занят

`sandbox:up` скажет, какой порт и какой контейнер его держит. Остановите эту программу или выберите другой порт в `apps/web/client/.env`:

```sh
SANDBOX_GATEWAY_PORT=13501
SANDBOX_MANAGER_PORT=13601
```

## Удалить всё

Перечисляйте только свои контейнеры. `docker system prune` и похожие команды удаляют и чужое, здесь они не нужны.

```sh
docker rm -f hive-sandbox-manager hive-sandbox-<id>
docker network rm hive-sandbox-net
docker volume rm hive-sandbox-state
docker rmi hive-sandbox-manager hive-sandbox-base
```

Папка сайта при этом остаётся.
