# Как устроен проект filelab (версия 0.3.2, тема 13: огибающая звуковой записи)

Документ отвечает на вопросы «что где лежит», «что где создаётся», «куда это идёт» и «где это описано».
Номера строк даны для версии 0.3.2: при правках сдвигаются, ищи по имени функции.

## 1. Картина целиком

```
 КОМПЬЮТЕР ПОЛЬЗОВАТЕЛЯ                          УЧЕБНАЯ VM (Ubuntu 24.04)
 ┌──────────────┐                 ┌──────────────────────────────────────────────────────────┐
 │  Браузер     │  HTTP :80       │  nginx (root master, www-data workers)    порт 80        │
 │  (страница + │ ───────────────▶│   ├─ /      → файлы из /var/www/filelab (index.html, app.js)
 │   app.js)    │                 │   └─ /api/  → прокси на 127.0.0.1:3000                    │
 └──────────────┘                 │                    │                                      │
                                  │                    ▼                                      │
   ssh / tailscale / проброс      │  filelab-api (server.mjs, польз. filelab)  127.0.0.1:3000 │
   портов VirtualBox              │   принимает файл, пишет вход на диск и строку в БД,       │
                                  │   отдаёт состояния и результаты. Тяжёлого не считает.     │
                                  │        │ пишет                       ▲ читает             │
                                  │        ▼                             │                    │
                                  │  ┌─────────────────────────────────────────────────────┐  │
                                  │  │ /var/lib/filelab  (владелец filelab, права 0750)    │  │
                                  │  │   filelab.db   — SQLite: очередь и состояния        │  │
                                  │  │   tmp/         — приём загрузки                     │  │
                                  │  │   jobs/<id>/in/input.wav, out/envelope.json,        │  │
                                  │  │               out/waveform.svg                      │  │
                                  │  └─────────────────────────────────────────────────────┘  │
                                  │        ▲ читает/пишет                  ▲ читает вход,      │
                                  │        │                               │ пишет результат   │
                                  │  filelab-worker (worker.mjs, польз. filelab)               │
                                  │   берёт задания из БД, держит лимит параллелизма,          │
                                  │   запускает ДОЧЕРНИЙ процесс, следит за временем,          │
                                  │   фиксирует итог, восстанавливается после аварий           │
                                  │        │ spawn (без shell)                                 │
                                  │        ▼                                                   │
                                  │  node processor/run.mjs <вход> <windowFrames> <каталог out>│
                                  │   (разбор WAV → окна min/max → envelope.json + SVG)        │
                                  └──────────────────────────────────────────────────────────┘
```

Главные идеи:
1. **API и обработчик — два независимых процесса и две службы systemd.** Между собой они не разговаривают:
   только через **базу SQLite** (состояния) и **файлы** на диске.
2. **Тяжёлая работа идёт в дочернем процессе.** Если он упадёт или зависнет, воркер и API живы.
3. **Все состояния хранятся в БД**, поэтому перезапуск любой части ничего не теряет.
4. **Код принадлежит root**, а службы работают от пользователя `filelab`, который не может переписать программу.

## 2. Процессы и службы

| Что | Как запускается | Пользователь | Слушает | Читает/пишет | Чего НЕ делает |
|---|---|---|---|---|---|
| **nginx** | служба `nginx` | root (master), www-data (workers) | `0.0.0.0:80` | читает `/var/www/filelab`; проксирует `/api/` | не считает и не хранит состояния |
| **API** | `filelab-api.service` → `node server.mjs` | `filelab` | `127.0.0.1:3000` (наружу не торчит) | БД, `tmp/`, `jobs/*/in`, чтение `jobs/*/out` | не обрабатывает аудио, не запускает процессор |
| **Воркер** | `filelab-worker.service` → `node worker.mjs` | `filelab` | ничего | БД, `jobs/*`, запускает детей | не принимает HTTP |
| **Ребёнок** | `node processor/run.mjs …` (запускает воркер на каждое задание) | `filelab` | ничего | читает `in/input.wav`, пишет `out/*` | не трогает БД |
| **sshd** | `ssh.service`/`ssh.socket` | root | `0.0.0.0:22` | — | — |
| **tailscaled** | служба `tailscaled` | root | интерфейс `tailscale0` (100.x.x.x) | — | доступ с ноутбука |

Связь с VirtualBox: NAT-правила на ПК: `127.0.0.1:2222 → VM:22` (SSH) и `127.0.0.1:8080 → VM:80` (сайт).

## 3. Что лежит в репозитории (`~/filelab`) и зачем

Только `~/filelab` идёт в git. Всё остальное на сервере создаётся из него или во время работы.

| Путь | Роль | Куда попадает на сервере |
|---|---|---|
| `server.mjs` | точка входа API: открывает БД, поднимает Express, ловит SIGTERM | `/opt/filelab/server.mjs` |
| `worker.mjs` | точка входа обработчика: очередь, дочерние процессы, восстановление | `/opt/filelab/worker.mjs` |
| `src/config.mjs` | чтение переменных окружения, лимиты, `jobDirs(id)` | `/opt/filelab/src/` |
| `src/db.mjs` | схема SQLite и **все** запросы; `claimNextJob`, `finishSucceeded`, `finishFailed` | `/opt/filelab/src/` |
| `src/api.mjs` | маршруты HTTP, приём загрузки (multer), проверки, формат ошибок | `/opt/filelab/src/` |
| `src/log.mjs` | одна JSON-строка на событие в stdout (дальше journald) | `/opt/filelab/src/` |
| `processor/wav.mjs` | строгий разбор WAV (PCM, 1 канал, 16 бит) | `/opt/filelab/processor/` |
| `processor/envelope.mjs` | окна min/max, проверки `windowFrames` и лимит 2000 окон | `/opt/filelab/processor/` |
| `processor/svg.mjs` | рисунок огибающей | `/opt/filelab/processor/` |
| `processor/run.mjs` | консольная программа ребёнка; атомарная запись результатов | `/opt/filelab/processor/` |
| `processor/errors.mjs` | `ProcessingError` — ожидаемая ошибка входных данных | `/opt/filelab/processor/` |
| `public/index.html`, `app.js`, `style.css` | веб-страница | `/var/www/filelab/` (копия) |
| `package.json`, `package-lock.json` | зависимости (express, multer) | `/opt/filelab/` + `node_modules/` |
| `VERSION` | версия; её же возвращает `/api/health` | `/opt/filelab/VERSION` |
| `deploy/install.sh` | установка/обновление | выполняется, сам не копируется |
| `deploy/filelab-api.service`, `filelab-worker.service` | шаблоны юнитов | `/etc/systemd/system/` |
| `deploy/nginx-filelab.conf` | шаблон сайта Nginx | `/etc/nginx/sites-available/filelab` |
| `deploy/filelab.env` | шаблон настроек | `/etc/filelab.env` (только если его ещё нет) |
| `test/` | автотесты (юнит и интеграционные), `npm test` | не устанавливаются |
| `tools/` | помощники: `lab.mjs`, `lab.sh` (испытания), `make-wav.mjs`, `spike-demo.mjs`, `selfcheck.sh` | не устанавливаются |
| `docs/` | `scenarios.md` (прогон испытаний), `defense.md` (защита), `architecture.md` (этот файл) | не устанавливаются |

## 4. Что лежит на сервере и кто это создал

```
/opt/filelab/                  ← ВЫПУСК. Создаёт install.sh. Владелец root, правка запрещена службам.
├── server.mjs  worker.mjs  package.json  package-lock.json  VERSION
├── src/  processor/           ← копии из репозитория
├── node_modules/              ← npm ci --omit=dev
├── COMMIT                     ← хэш коммита Git (с суффиксом -dirty, если дерево было не чистым)
└── SHA256SUMS                 ← суммы собственных файлов (без node_modules)
/opt/filelab.prev/             ← предыдущий выпуск для отката (создаёт install.sh)

/var/www/filelab/              ← копия public/ для Nginx (install.sh), владелец root
/var/lib/filelab/              ← ДАННЫЕ. Создаёт install.sh (каталог) и сами службы (содержимое). Владелец filelab, 0750.
├── filelab.db  (+ -wal, -shm) ← SQLite; создаёт и мигрирует схему любой из процессов при старте
├── tmp/                       ← API принимает сюда загрузку под случайным именем (UUID)
└── jobs/<UUID задания>/
    ├── in/input.wav           ← API после проверок переносит сюда файл (rename)
    └── out/
        ├── envelope.json      ← создаёт ребёнок (через *.tmp-<pid> + rename)
        └── waveform.svg

/etc/filelab.env               ← настройки служб (создаёт install.sh один раз; потом правишь сам)
/etc/systemd/system/filelab-api.service  и  filelab-worker.service
/etc/nginx/sites-available/filelab  +  ссылка в sites-enabled/
/usr/local/bin/node → /opt/node24/bin/node   ← ставится руками по руководству
```

**Права** (проверяются аудитом и `ls -ld`):

| Путь | Владелец | Кто может писать | Зачем так |
|---|---|---|---|
| `/opt/filelab`, `/var/www/filelab` | root | только root | служба не может переписать ни программу, ни страницу |
| `/var/lib/filelab` | filelab (0750) | filelab | данные видят только служба и root; Nginx их не читает, результаты отдаёт API |
| `/etc/filelab.env`, юниты, конфиг Nginx | root | только root | настройки не меняет само приложение |

## 5. Что делает `deploy/install.sh` (по шагам, строки `install.sh`)

1. Проверки: root, `/usr/local/bin/node`, `npm`, `nginx`, `curl`, Node ≥ 22, наличие всех нужных файлов.
2. **Сборка во временном каталоге** `/opt/.filelab-stage.*`: копируются **явный список** файлов, `src/*.mjs`, `processor/*.mjs`; `npm ci --omit=dev --ignore-scripts` (строка 43).
3. В выпуск пишутся `COMMIT` и `SHA256SUMS` (строка 54).
4. Создаётся пользователь `filelab` (строка 58): системный, без входа (`/usr/sbin/nologin`), домашний каталог `/var/lib/filelab`.
5. Службы останавливаются; если найдена демо-установка (`.infrastructure-demo`, строка 61), её данные и настройки убираются в `*.demo-<время>`.
6. `/var/lib/filelab` создаётся с владельцем `filelab`; `/etc/filelab.env` пишется **только если его нет** (или это демо).
7. **Атомарная замена выпуска:** старый `/opt/filelab` → `/opt/filelab.prev`, новый становится на его место, владелец root.
8. `/var/www/filelab` очищается и заполняется копией `public/`.
9. Ставятся юниты и сайт Nginx, `nginx -t` (строка 99), `daemon-reload`, `enable`, `restart` служб, `reload` Nginx.
10. Проверка: `/api/health` через Nginx должен вернуть `status: ok`, версию из `VERSION` и тему `13`.

## 6. Жизненный цикл одного задания

```
Браузер          nginx            API (server.mjs)                БД / диск                Воркер            Ребёнок
  │ POST /api/jobs │                  │                              │                       │                 │
  │ (файл+params)  │ ≤64 MiB, иначе   │                              │                       │                 │
  │───────────────▶│ 413 (JSON)       │                              │                       │                 │
  │                │─────────────────▶│ multer → tmp/<uuid>          │                       │                 │
  │                │                  │  ≤10 MiB, 1 файл, params OK? │                       │                 │
  │                │                  │ mkdir jobs/<id>/{in,out}     │                       │                 │
  │                │                  │ rename tmp → in/input.wav    │                       │                 │
  │                │                  │ INSERT jobs(queued)+job_files│──▶ state=queued       │                 │
  │◀───────────────│◀─────────────────│ 202 {id, state:queued}       │   журнал job.accepted │                 │
  │                │                  │                              │                       │                 │
  │                │                  │                              │  каждые POLL_MS (0,5 с)│                 │
  │                │                  │                              │◀── claimNextJob ──────│ BEGIN IMMEDIATE │
  │                │                  │                              │   queued → running     │ (если есть слот)│
  │                │                  │                              │                       │ spawn(node run.mjs вход W out)
  │                │                  │                              │◀ child_pid ───────────│────────────────▶│ (ждёт TEST_DELAY_MS)
  │                │                  │                              │   журнал job.started   │                 │ parseWav → computeEnvelope
  │                │                  │                              │                       │                 │ → renderSvg
  │                │                  │                              │◀ out/*.tmp-<pid> → rename ──────────────│ пишет результаты
  │                │                  │                              │                       │◀ exit 0 + JSON  │
  │                │                  │                              │                       │ проверяет оба файла
  │                │                  │                              │◀ finishSucceeded ─────│
  │                │                  │                              │   running → succeeded  │ журнал job.succeeded
  │ GET /api/jobs/<id> (опрос раз в 2 с)                             │                       │
  │───────────────▶│─────────────────▶│ читает БД ──────────────────▶│                       │
  │◀──────────────── {state, results:[{name,size,url}]}              │                       │
  │ GET …/results/envelope.json       │ имя берётся из job_results ──▶│ sendFile jobs/<id>/out/…
```

**Состояния задания** (меняются только так):

```
                 claimNextJob (воркер)             finishSucceeded
   queued ───────────────────────────▶ running ───────────────────────▶ succeeded
 (создаёт API)                            │
                                          └───── finishFailed ────────▶ failed   (error_code + error_message)
```

| Переход | Кто | Условие | Где в коде |
|---|---|---|---|
| (нет) → `queued` | API | файл принят, параметры верны | `src/api.mjs:125` `db.createJob` |
| `queued` → `running` | воркер | есть свободный слот (`MAX_CONCURRENCY`), задание самое старое | `src/db.mjs:93` `claimNextJob` |
| `running` → `succeeded` | воркер | ребёнок вышел с кодом 0 **и** оба файла есть на диске | `worker.mjs:40` `finish`, `src/db.mjs:106` |
| `running` → `failed` | воркер | ошибка входа (`code 2`), тайм-аут, сбой ребёнка, остановка воркера, восстановление после аварии | `worker.mjs:31` `fail`, `src/db.mjs:113` |

Условие `WHERE state='queued'` / `WHERE state='running'` в SQL делает переходы **идемпотентными**: повторный вызов ничего не меняет, двойного запуска не бывает.

## 7. Обмен между воркером и ребёнком

| Что | Как |
|---|---|
| Запуск | `spawn(process.execPath, [processor/run.mjs, in/input.wav, windowFrames, out], { shell:false, cwd: jobs/<id>, env: {TEST_DELAY_MS} })` (`worker.mjs:97`) |
| Окружение ребёнка | только `TEST_DELAY_MS`; ничего из окружения службы не передаётся |
| Успех | код выхода **0**, в stdout одна JSON-строка с итогом (`summary`) |
| Плохой вход | код выхода **2**, в stderr JSON `{code, message}` → воркер записывает его как `error` задания |
| Внутренняя ошибка | код **1** или смерть по сигналу → `failed/internal_error`, хвост stderr в журнал (`job.child_crashed`) |
| Тайм-аут | воркер ставит таймер (`worker.mjs:120`, `JOB_TIMEOUT_MS`), по истечении `SIGKILL` → `failed/timeout` |
| Остановка воркера | `SIGKILL` детям после ожидания `SHUTDOWN_GRACE_MS` → `failed/interrupted` |

## 8. Предметная часть (операция «огибающая»)

1. `parseWav` (`processor/wav.mjs:5`): RIFF-блоки по порядку, нужные `fmt ` и `data`; PCM, 1 канал, 16 бит; размер `data` чётный и не больше файла.
2. `computeEnvelope` (`processor/envelope.mjs:7`): окна по `windowFrames` отсчётов, для каждого минимум и максимум. **`endFrame` не входит в окно** (`[start, end)`), последнее окно может быть короче.
3. `renderSvg` (`processor/svg.mjs:27`): по одному вертикальному отрезку на окно, оси с подписями (отсчёты и время).
4. `processFile` (`processor/run.mjs:22`): пишет `envelope.json` и `waveform.svg` через временный файл и `rename` (`writeAtomic`, строка 10).

Формат `envelope.json`: `sampleRate, totalFrames, durationSeconds, windowFrames, windowCount, windows[{startFrame, endFrame, min, max}]`.
С `expected.json` связь такая: `minimums` = `windows[].min`, `maximums` = `windows[].max`, `intervals` = пары `[startFrame, endFrame]`.

Для файла из комплекта (`-4, 1, 3, -2, 0`, окно 2) получается `min [-4,-2,0]`, `max [1,3,0]`, интервалы `[0,2] [2,4] [4,5]`.

## 9. Где какое ограничение и какой код ошибки

| Ограничение | Где проверяется | Результат |
|---|---|---|
| Тело запроса ≤ 64 MiB | Nginx `client_max_body_size` | `413`, JSON `too_large` |
| Файл ≤ 10 MiB | multer, `src/config.mjs:42` | `413 too_large` |
| Сумма ≤ 50 MiB, файлов ≤ 10 | `src/config.mjs:43-44`, `src/api.mjs` | `413` / `400 bad_files` |
| Для темы 13 ровно один файл | `src/api.mjs` | `400 bad_files` |
| `params`: JSON-объект, `windowFrames` — целое ≥ 1 | `src/api.mjs:20` `parseParams` | `400 invalid_params` |
| Битая форма загрузки, лишнее поле, превышение числа частей | multer, `src/api.mjs:85` `receiveUpload` | `400 bad_request` |
| Любой неизвестный запрос | маршрут-заглушка | `404 not_found` |
| Нет такого результата/задания | `src/api.mjs` | `404 not_found`, `result_not_found` |
| Не WAV / обрезан / пуст / не PCM16 mono | `processor/wav.mjs` | `failed`: `not_wav`, `truncated`, `empty`, `bad_wav`, `unsupported_format` |
| `windowFrames` > числа отсчётов | `processor/envelope.mjs` | `failed`: `window_too_large` |
| Плохой `windowFrames` при прямом запуске процессора из консоли (через API до этого не доходит: там `invalid_params`) | `processor/run.mjs:51`, `envelope.mjs` | код выхода 2, `bad_window` |
| Окон больше 2000 | `processor/envelope.mjs:3` | `failed`: `too_many_windows` |
| Обработка дольше 120 с | воркер | `failed`: `timeout` |
| Воркер остановлен/упал во время работы | воркер | `failed`: `interrupted` |
| Сбой ребёнка | воркер | `failed`: `internal_error` |
| Ребёнок вышел с кодом 2, но stderr не разобрать | воркер | `failed`: `processing_error` |

Формат любой ошибки API (отдаётся в двух видах сразу): `{ "code": "...", "message": "...", "error": { "code": "...", "message": "..." } }`.

## 10. Что происходит при отказах

| Событие | Реакция | Где в коде |
|---|---|---|
| Перезапуск или падение **API** | воркер и ребёнок работают, задания не прерываются; состояния в БД; страница пишет «Нет связи» и догоняет | отдельный процесс, `server.mjs:18` |
| `kill -9` **воркера** | systemd перезапускает службу (`Restart=on-failure`); при старте `recover()` проверяет PID оставшегося дочернего процесса, при необходимости завершает его и помечает `running` как `failed/interrupted`, очередь продолжается | `worker.mjs:161`, `:211` |
| Ребёнок пережил воркера | `recover()` находит его по `/proc/<pid>/cmdline` (`isOurChild`, `:152`), убивает и ждёт; если не вышло, воркер падает и systemd пробует снова | `worker.mjs:152-179` |
| `systemctl stop` / перезагрузка | с `KillMode=mixed` SIGTERM сначала получает только worker; он перестаёт брать задания, ждёт до 8 с, затем завершает детей и помечает оставшиеся задания `interrupted`; после `TimeoutStopSec=15` systemd добивает оставшиеся процессы cgroup | `worker.mjs:181` `shutdown` |
| Сбой ребёнка, код ≠ 0/2 | `job.child_crashed` в журнал, `failed/internal_error` | `worker.mjs:40` |
| База занята | SQLite ждёт до 5 с (`busy_timeout`); ошибки пишутся как `worker.tick_error` / `worker.db_error` | `src/db.mjs:43-44` |
| Перезагрузка ОС | `nginx`, API, воркер включены в автозапуск; `recover()` закрывает то, что шло в момент выключения; данные на диске | `deploy/*.service` (`WantedBy`) |
| Перезапуск Nginx | API и воркер не затронуты; пока Nginx стоит, страница недоступна | — |

## 11. Журнал (что и где смотреть)

Все события — одна JSON-строка в stdout службы; их собирает journald: `sudo journalctl -u filelab-api -u filelab-worker -o cat`.
Найти историю задания: `joblog <id>` из `tools/lab.sh`.

| Событие | Кто пишет | Когда |
|---|---|---|
| `api.listening`, `api.stopping` | API | старт и остановка |
| `job.accepted` | API | файл принят, задание в очереди |
| `worker.started`, `worker.recovered`, `worker.stopping`, `worker.stopped` | воркер | старт (с числом прерванных), остановка |
| `job.started` | воркер | выдано заданию; поля `pid` ребёнка, `queueWaitMs`, `testDelayMs` (если задан) |
| `job.succeeded`, `job.failed` | воркер | итог; поля `code`, `message`, `runMs` |
| `job.child_crashed`, `job.spawn_error` | воркер | сбой ребёнка / не удалось запустить |
| `recovery.kill_orphan`, `recovery.child_alive` | воркер | восстановление нашло и убило процесс-сироту / не смогло его убить |
| `worker.tick_error`, `worker.db_error`, `worker.fatal`, `api.error` | оба | внутренние ошибки |

## 12. Настройки (`/etc/filelab.env`, читает `src/config.mjs`)

| Переменная | По умолчанию | Кто использует | Смысл |
|---|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `3000` | API | куда слушать (наружу не открыто) |
| `DATA_DIR` | `/var/lib/filelab` | оба | где БД и задания |
| `STATIC_DIR` | нет | API (только разработка) | в проде статику отдаёт Nginx |
| `MAX_CONCURRENCY` | `1` | воркер | сколько заданий одновременно (1…16) |
| `JOB_TIMEOUT_MS` | `120000` | воркер | предельное время обработки |
| `SHUTDOWN_GRACE_MS` | `8000` | воркер | сколько ждать при остановке |
| `POLL_MS` | `500` | воркер | как часто смотреть очередь |
| `TEST_DELAY_MS` | `0` | воркер → ребёнок | **тестовая** задержка перед обработкой |

После правки: `sudo systemctl restart filelab-worker` (API эти значения не читает; `tools/lab.sh` → `setenv` делает это сам).

## 13. Веб-страница (`public/`)

- `index.html` — форма (файл + `windowFrames`), список заданий, карточка задания.
- `app.js` — ходит только на `/api/*`: отправка (`submit`, строка 165), опрос списка раз в 2 с (`refreshAll`, 139), карточка (`renderDetail`, 90).
- Состояние страницы берётся с сервера; выбранное задание хранится в адресе (`#id`), поэтому после закрытия вкладки задание находится заново.
- Недоверенный текст (имя файла, сообщения) выводится только через `textContent`; SVG показывается через `<img>`, скрипты в нём не выполняются.

## 14. Порты и доступ

| Порт | Кто слушает | Доступ |
|---|---|---|
| 22 | sshd (через `ssh.socket`) | из ПК: `ssh -p 2222 …` (NAT-правило); с ноутбука: `ssh b4bah@100.x.x.x` (Tailscale) |
| 80 | nginx (`0.0.0.0`) | на ПК `http://127.0.0.1:8080/`; по Tailscale `http://100.x.x.x/` |
| 3000 | API | **только `127.0.0.1`**, снаружи недоступен (аудит это подтверждает) |

## 15. Где что описано и как это проверять

| Вопрос | Где смотреть |
|---|---|
| Как всё устроено | этот файл |
| Пошаговый прогон испытаний с командами и ожидаемым | `docs/scenarios.md` |
| Сверка с протоколом проверки, трассировка задания, вопросы на защиту | `docs/defense.md` |
| Как установить | `deploy/install.sh` (+ README) |
| Как проверить автоматически | `npm test`: `test/processor.test.mjs` (WAV, окна, SVG, консоль), `test/api.test.mjs` (реальные API+воркер: лимиты, очередь, рестарт API, `kill -9`, тайм-аут), `test/lab.test.mjs` (ID серий и односнимочное измерение параллелизма) |
| Контрольные факты темы | `cases/13/expected.json` из комплекта; сверка в разделе 8 |
