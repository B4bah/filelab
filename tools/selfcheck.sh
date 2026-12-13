#!/usr/bin/env bash
# Самопроверка стенда filelab. Это АНАЛОГ audit-linux.sh из комплекта преподавателя, но не замена ему:
# проверяющий запускает свою копию. Здесь только читаем состояние, ничего не меняем и не чиним.
# Запуск:  sudo bash tools/selfcheck.sh | tee ~/evidence/selfcheck.txt
set -u
fails=0
section() { printf '\n===== %s =====\n' "$1"; }
ok()   { printf '[ OK ] %s\n' "$1"; }
bad()  { printf '[FAIL] %s\n' "$1"; fails=$((fails + 1)); }
prop() { systemctl show "$1" -p "$2" --value 2>/dev/null; }

[ "$(id -u)" -eq 0 ] || echo "ВНИМАНИЕ: запущено не от root, журнал и процессы могут быть показаны не полностью"

section "Система"
# shellcheck disable=SC1091
. /etc/os-release 2>/dev/null
echo "ОС: ${PRETTY_NAME:-неизвестно}"
echo "Ядро: $(uname -r)"
echo "Время: $(date -u +%Y-%m-%dT%H:%M:%SZ)"

section "Node"
echo "node: $(/usr/local/bin/node --version 2>&1)   путь: $(readlink -f /usr/local/bin/node)"
echo "npm:  $(/usr/local/bin/npm --version 2>&1 | head -1)"

section "Выпуск"
echo "VERSION: $(cat /opt/filelab/VERSION 2>/dev/null || echo нет)"
echo "COMMIT:  $(cat /opt/filelab/COMMIT 2>/dev/null || echo нет)"
if ( cd /opt/filelab 2>/dev/null && sha256sum -c SHA256SUMS --quiet 2>/dev/null ); then ok "SHA256SUMS выпуска сходятся"; else bad "SHA256SUMS не сходятся или нет файла"; fi
ls -ld /opt/filelab /var/www/filelab /var/lib/filelab /etc/filelab.env 2>&1

section "Службы"
for u in filelab-api filelab-worker nginx; do
  echo "--- $u"
  systemctl show "$u" -p ActiveState -p SubState -p UnitFileState -p User -p MainPID -p NRestarts \
    -p Restart -p KillMode -p ExecMainStartTimestamp 2>&1
done

section "Процессы приложения"
# shellcheck disable=SC2009
ps -eo user,pid,ppid,etime,args | grep -E '[n]ode .*(server|worker|run)\.mjs' || echo "процессов приложения нет"

section "Порты"
ss -ltnp 2>/dev/null | grep -E ':(80|3000)[[:space:]]' || echo "на 80 и 3000 никто не слушает"

section "API"
echo "через Nginx: $(curl -sS -m 5 http://127.0.0.1/api/health 2>&1)"
echo "напрямую:    $(curl -sS -m 5 http://127.0.0.1:3000/api/health 2>&1)"

section "Журналы (последние строки)"
for u in filelab-api filelab-worker; do
  echo "--- $u"
  journalctl -u "$u" -n 12 --no-pager -o cat 2>&1
done

section "Итог"
expect() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (получено: «$2», ожидалось: «$3»)"; fi; }
for u in filelab-api filelab-worker; do
  expect "$u запущен" "$(prop "$u" ActiveState)" active
  expect "$u включён в автозапуск" "$(prop "$u" UnitFileState)" enabled
  expect "$u работает от пользователя filelab" "$(prop "$u" User)" filelab
done
expect "nginx запущен" "$(prop nginx ActiveState)" active
if ss -ltn 2>/dev/null | grep -qE '(^|[[:space:]])(0\.0\.0\.0|\*|\[::\]):3000[[:space:]]'; then
  bad "порт 3000 слушает на всех адресах: API доступен снаружи в обход Nginx"
else
  ok "порт 3000 не торчит наружу"
fi
expect "каталог выпуска принадлежит root" "$(stat -c %U /opt/filelab 2>/dev/null)" root
expect "данные принадлежат filelab" "$(stat -c %U /var/lib/filelab 2>/dev/null)" filelab
echo
if [ "$fails" -eq 0 ]; then echo "Замечаний нет."; else echo "Замечаний: $fails"; fi
