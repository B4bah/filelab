# Испытания перед сдачей: пошаговый прогон на VM

Все команды выполняются **на VM** в каталоге `~/filelab`, если не сказано иное. Для каждого сценария записывай:
дату и время (UTC), версию, параметры, идентификаторы заданий, **ожидалось**, **получилось**, и где лежит доказательство
(вывод команды, строка журнала). Заранее придуманное «всё работает» вместо факта не засчитывается.

## 0. Подготовка

```bash
cd ~/filelab
source tools/lab.sh          # функции: setenv, mainpid, childpid, joblog
mkdir -p ~/evidence          # сюда удобно складывать выводы:  команда | tee -a ~/evidence/s05.txt
curl -s localhost/api/health # версия должна совпасть с  cat /opt/filelab/VERSION
```

Помощник заданий (`tools/lab.mjs`):

| Команда | Что делает |
|---|---|
| `node tools/lab.mjs submit [--append] [--count N] [--window W] [--file f.wav] [--bad] [--params 'JSON']` | отправляет N заданий |
| `node tools/lab.mjs watch [id ...]` | следит за заданиями, печатает смены состояний и максимум одновременных running |
| `node tools/lab.mjs show [id]` | одно задание целиком |
| `node tools/lab.mjs list` | последние задания |
| `node tools/lab.mjs last` | номера последних отправленных |
| `node tools/lab.mjs report [id ...\|--all]` | таблица в Markdown для отчёта (с ожиданием и временем обработки) |

Настройки (`setenv ИМЯ ЗНАЧЕНИЕ`) меняют `/etc/filelab.env` и перезапускают **только обработчик**. Делай это, когда нет заданий в `running`.
`TEST_DELAY_MS` — это **тестовая** задержка перед обработкой, она не полезное вычисление; в отчёте так и пиши.

Перед началом: `setenv MAX_CONCURRENCY 1` и `setenv TEST_DELAY_MS 0`.

---

## 1. Обычное задание по своей теме

Контрольный пример из ТЗ: отсчёты -4, 1, 3, -2, 0 и окно 2.

```bash
node tools/make-wav.mjs contract /tmp/c.wav
node tools/lab.mjs submit --file /tmp/c.wav --window 2
node tools/lab.mjs watch
ID=$(node tools/lab.mjs last)
curl -s localhost/api/jobs/$ID/results/envelope.json | node -e '
  const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log("минимумы:", d.windows.map(w => w.min), "максимумы:", d.windows.map(w => w.max));
  console.log("последнее окно:", d.windows.at(-1));'
```

**Ожидается:** задание `succeeded`; минимумы `[-4,-2,0]`, максимумы `[1,3,0]`; последнее окно `startFrame 4, endFrame 5`.
Для наглядного SVG сделай задание без параметров (`node tools/lab.mjs submit`), скачай `waveform.svg` на ПК
(`scp -P 2222 ...` или через браузер по ссылке из страницы) и приложи картинку.

**Запиши:** параметры, результат, основание правильности (расчёт из ТЗ вручную совпал). Это твой **успешный случай** для отчёта.


### 1б. Другой допустимый параметр без изменения кода

Тот же файл, другие значения `windowFrames`. Ничего не перезапускаем и не правим.

```bash
node tools/lab.mjs submit --file /tmp/c.wav --window 1
node tools/lab.mjs submit --append --file /tmp/c.wav --window 3
node tools/lab.mjs submit --append --file /tmp/c.wav --window 5
node tools/lab.mjs watch
for ID in $(node tools/lab.mjs last); do
  curl -fsS "localhost/api/jobs/$ID/results/envelope.json" > "$HOME/evidence/envelope-$ID.json"
done
```

Флаг `--append` добавляет ID нового задания к ID, сохранённым предыдущим вызовом `submit`; без него список ID заменяется. Так `watch` проверяет все три задания, а не только последнее. Скачай `envelope.json` каждого задания и сравни его поля с таблицей ниже.

**Ожидается** (проверено на этом же файле):

| windowFrames | окон | минимумы | максимумы | интервалы |
|---|---|---|---|---|
| 1 | 5 | -4, 1, 3, -2, 0 | -4, 1, 3, -2, 0 | [0,1] [1,2] [2,3] [3,4] [4,5] |
| 3 | 2 | -4, -2 | 3, 0 | [0,3] [3,5] |
| 5 | 1 | -4 | 3 | [0,5] |

А `windowFrames` = 6 (больше числа отсчётов) даёт `failed` с кодом `window_too_large`: параметр допустимый по форме, но не по смыслу для этого файла. Проверь это отдельно, добавив ID в текущий список:

```bash
node tools/lab.mjs submit --append --file /tmp/c.wav --window 6
node tools/lab.mjs watch
```

## 2. Неправильный параметр

```bash
DB=/var/lib/filelab/filelab.db
BEFORE=$(sudo sqlite3 -readonly "$DB" 'SELECT COUNT(*) FROM jobs;')
SINCE=$(date --iso-8601=seconds)

node tools/lab.mjs submit --window 0 | tee ~/evidence/s02-zero.txt
node tools/lab.mjs submit --params '{oops' | tee ~/evidence/s02-json.txt

AFTER=$(sudo sqlite3 -readonly "$DB" 'SELECT COUNT(*) FROM jobs;')
printf 'jobs before=%s after=%s\n' "$BEFORE" "$AFTER" | tee ~/evidence/s02-count.txt

sudo journalctl -u filelab-worker --since "$SINCE" --no-pager -o cat \
  | grep '"event":"job.started"' || echo 'OK: worker не запускал задания после начала проверки'
```

**Ожидается:** оба запроса `400` с понятным сообщением (`invalid_params`); точное число строк `jobs` в SQLite не изменилось; в журнале worker нет записей `job.started` для этих запросов. Список `GET /api/jobs` ограничен последними 100 заданиями, поэтому для сравнения полного количества используйте запрос к SQLite, а не `list | tail -2`.

## 3. Неправильное содержимое файла

```bash
node tools/lab.mjs submit --bad                         # мусор вместо WAV
node tools/lab.mjs watch
: > /tmp/empty.wav
node tools/lab.mjs submit --file /tmp/empty.wav         # пустой файл
node tools/lab.mjs watch
node tools/lab.mjs submit                               # нормальное задание ПОСЛЕ плохих
node tools/lab.mjs watch
curl -s -o /dev/null -w "health: %{http_code}\n" localhost/api/health
```

**Ожидается:** первое `failed` с кодом `not_wav`, второе `failed` с кодом `empty`, третье `succeeded`; API жив, очередь не зависла.
Найди в журнале причину: `joblog ID_ПЕРВОГО`. Это твой **неуспешный случай** для отчёта: причина, состояние задания, журнал
и состояние следующих заданий (третье выполнилось).

## 4. Закрытие страницы после приёма

```bash
setenv TEST_DELAY_MS 4000
node tools/make-wav.mjs sine /tmp/s.wav        # и скопируй /tmp/s.wav на ПК, чтобы выбрать его в браузере
```

В браузере на ПК открой `http://127.0.0.1:8080/`, выбери `s.wav`, окно 80, «Отправить», **сразу закрой вкладку**.
Подожди 6 секунд, открой страницу заново.

**Ожидается:** в списке есть задание, оно `succeeded`, по клику видны результаты и картинка. Состояние взято с сервера, а не из памяти браузера.
Сделай скриншот и запиши номер задания (виден в журнале: `joblog ID`).

## 5. Три задания при лимите 1

```bash
setenv MAX_CONCURRENCY 1
setenv TEST_DELAY_MS 2500
node tools/lab.mjs submit --count 4
node tools/lab.mjs watch | tee ~/evidence/s05.txt
```

**Ожидается:** строка «Одновременно running (максимум по снимкам GET /api/jobs): 1»; все 4 задания в конечном состоянии; ожидание растёт примерно на 2,5 с у каждого следующего.
Таблицу из конца вывода вставь в отчёт как замер.

## 6. Те же задания при лимите 2

```bash
setenv MAX_CONCURRENCY 2
node tools/lab.mjs submit --count 4
for i in 1 2 3 4 5; do curl -s -o /dev/null -w "health: %{http_code} за %{time_total} с\n" localhost/api/health; sleep 0.4; done
node tools/lab.mjs watch | tee ~/evidence/s06.txt
```

**Ожидается:** «максимум по снимкам GET /api/jobs: 2»; во время обработки `/api/health` отвечает `200` быстро (десятки миллисекунд).

## 7. Остановка обработчика при непустой очереди

```bash
setenv MAX_CONCURRENCY 1
setenv TEST_DELAY_MS 2000
sudo systemctl stop filelab-worker
node tools/lab.mjs submit --count 3
node tools/lab.mjs list | tail -5               # три queued
curl -s localhost/api/jobs | head -c 200; echo  # API работает и показывает очередь
sudo systemctl start filelab-worker
node tools/lab.mjs watch
```

**Ожидается:** пока обработчик остановлен, все три в `queued`, API отвечает; после запуска задания выполняются **в порядке приёма** (в таблице порядок `startedAt` совпадает с порядком `createdAt`).

## 8. Аварийное завершение обработчика (kill -9)

Самый важный опыт. По ТЗ перед ним нужно убедиться, что `running` действительно наблюдалось.

```bash
setenv MAX_CONCURRENCY 1
setenv TEST_DELAY_MS 8000
node tools/lab.mjs submit --count 2             # A пойдёт в running, B будет ждать
sleep 2
node tools/lab.mjs list | tail -4               # УБЕДИСЬ: один running и один queued
MAIN=$(mainpid); CHILD=$(childpid); echo "обработчик=$MAIN  дочерний процесс=$CHILD"
ps -o pid,ppid,user,args -p $MAIN,$CHILD
sudo kill -9 $MAIN
sleep 1
ps -p $CHILD >/dev/null && echo "дочерний процесс ЖИВ" || echo "дочерний процесс завершён"
sleep 4
systemctl status filelab-worker --no-pager | head -8     # служба снова active, другой Main PID
node tools/lab.mjs watch
sudo journalctl -u filelab-worker --since "-3min" --no-pager -o cat | grep -E "recover|interrupted|orphan|started|stopp"
```

**Ожидается:** A становится `failed` с кодом `interrupted`; B после этого выполняется и становится `succeeded` (ожидавшая работа не потеряна);
`running` не остаётся. Служба сама поднялась через ~3 с (`Restart=on-failure`).

**Про дочерний процесс:** при аварийном `kill -9` основного PID systemd перезапускает worker; при старте `recover()` проверяет PID ребёнка по `/proc`, при необходимости убивает его и записывает `recovery.kill_orphan`. При штатной остановке службы (сценарий 10) действует другой путь: `KillMode=mixed` сначала посылает SIGTERM только основному процессу worker, чтобы он сам выдержал grace period и корректно выставил `interrupted`.

## 9. Перезапуск только API

```bash
setenv MAX_CONCURRENCY 1
setenv TEST_DELAY_MS 5000
node tools/lab.mjs submit
sleep 1
echo "обработчик до: $(mainpid)"
sudo systemctl restart filelab-api
echo "обработчик после: $(mainpid)"                      # должен совпасть
node tools/lab.mjs watch
ID=$(node tools/lab.mjs last); joblog $ID
```

**Ожидается:** номер процесса обработчика не изменился, задание дошло до `succeeded` без `interrupted`; `watch` может один раз написать «API недоступен», пока API перезапускается; готовые результаты прежних заданий скачиваются.

## 10. Перезагрузка Linux

Важно: явно установи `MAX_CONCURRENCY=1`. Настройка сохраняется в `/etc/filelab.env` между сценариями; если перед этим выполнялся сценарий 6, там может оставаться значение `2`, и тогда оба задания могут одновременно перейти в `running` вместо требуемой пары `running` + `queued`.

```bash
setenv MAX_CONCURRENCY 1
setenv TEST_DELAY_MS 20000
node tools/lab.mjs submit --count 2 | tee ~/evidence/s10-submit.txt
sleep 2
node tools/lab.mjs list | tee ~/evidence/s10-before-reboot.txt  # УБЕДИСЬ: ровно один running и один queued
sudo reboot
```

SSH оборвётся. Подожди минуту и зайди снова:

```bash
cd ~/filelab
source tools/lab.sh
systemctl is-enabled filelab-api filelab-worker nginx
systemctl is-active filelab-api filelab-worker nginx
systemctl show -p KillMode --value filelab-worker  # mixed
curl -fsS localhost/api/health                     # версия должна совпасть с /opt/filelab/VERSION
node tools/lab.mjs list | tee ~/evidence/s10-after-reboot.txt
# Автоматически извлеки оба реальных UUID из сохранённого вывода submit (порядок приёма):
JOB1=$(awk '$2 == 202 {print $3; exit}' ~/evidence/s10-submit.txt)
JOB2=$(awk '$2 == 202 {n++; if (n == 2) {print $3; exit}}' ~/evidence/s10-submit.txt)
printf 'Задание 1: %s\nЗадание 2: %s\n' "$JOB1" "$JOB2"
node tools/lab.mjs watch "$JOB1" "$JOB2" | tee ~/evidence/s10-watch.txt
# Проверь результат одного задания, которое успешно завершилось ДО reboot:
curl -fsS localhost/api/jobs/564cd547-1bf2-4fe9-9f86-ba9bf40b5e42/results/envelope.json >/dev/null && echo "старый результат доступен" | tee ~/evidence/s10-old-result.txt
```

**Важно:** не вводи строки `ID_ПЕРВОГО` и `ID_ВТОРОГО` буквально — это были бы текстовые заглушки, а не идентификаторы заданий. Команды `awk` выше извлекают реальные UUID из файла `s10-submit.txt`.

**Ожидается:** все службы `enabled` и `active` без твоего вмешательства, **а SSH-вход снова работает** (проверяющий заходит именно так); первое задание, шедшее в момент перезагрузки, становится `failed/interrupted`
(при остановке обработчик ждёт до 8 с, затем закрывает его и записывает `interrupted`); второе, оставшееся `queued`, выполняется после загрузки и становится `succeeded`; старый результат скачивается; `running` в списке не остаётся (кроме выполняющегося прямо сейчас).

## 11. Выход из SSH: работа продолжается

```bash
setenv TEST_DELAY_MS 10000
node tools/lab.mjs submit --count 2
sleep 1; node tools/lab.mjs list | tail -3
exit                                   # закрой SSH-сессию совсем
```

Через 25 секунд зайди снова (или открой страницу `http://127.0.0.1:8080/` на ПК) и проверь:

```bash
cd ~/filelab && node tools/lab.mjs list
```

**Ожидается:** оба задания `succeeded`. Службы принадлежат systemd, а не твоей сессии, поэтому выход их не затрагивает.

---

## Финальные проверки

```bash
setenv TEST_DELAY_MS 0
setenv MAX_CONCURRENCY 1
cat /opt/filelab/VERSION; curl -s localhost/api/health          # одна и та же версия
cat /opt/filelab/COMMIT
( cd /opt/filelab && sha256sum -c SHA256SUMS --quiet && echo "суммы сходятся" )
sudo bash ~/audit-linux.sh | tee ~/evidence/audit.txt     # из комплекта преподавателя (scp на VM)
sudo systemctl is-enabled ssh ssh.socket                 # доступ проверяющего после перезагрузки
```

С ПК: `node check-http.mjs http://127.0.0.1:8080 cases/13 report-13`. Нужно, чтобы `outcome` был `transport_passed_semantic_review_required`, а содержимое `envelope.json` совпало с `expected.json`.

## Как оформить замер времени

Таблица из `node tools/lab.mjs report` содержит три отметки времени для каждого задания (UTC):
`createdAt` — момент записи задания в БД при приёме; `startedAt` — момент, когда обработчик взял его из очереди;
`finishedAt` — момент записи итога. **Ожидание** = `startedAt − createdAt` (включает до `POLL_MS` = 0,5 с опроса очереди и ожидание
свободного места под лимит); **обработка** = `finishedAt − startedAt` (на испытаниях включает тестовую задержку `TEST_DELAY_MS`,
укажи это явно).

## Шаблон строки журнала прогона

| № | Сценарий | Дата и время (UTC) | Версия | Параметры | Идентификаторы | Ожидалось | Получилось | Доказательство |
|---|---|---|---|---|---|---|---|---|
