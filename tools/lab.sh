# Функции для испытаний. Подключать в текущую сессию так:   source tools/lab.sh

# setenv ИМЯ ЗНАЧЕНИЕ — меняет строку в /etc/filelab.env и перезапускает ТОЛЬКО обработчик
# (API эти значения не читает). Делай это, когда нет заданий в running: перезапуск их прервёт.
setenv() {
  [ $# -eq 2 ] || { echo "использование: setenv ИМЯ ЗНАЧЕНИЕ"; return 1; }
  if grep -q "^$1=" /etc/filelab.env; then
    sudo sed -i "s/^$1=.*/$1=$2/" /etc/filelab.env
  else
    echo "$1=$2" | sudo tee -a /etc/filelab.env >/dev/null
  fi
  sudo systemctl restart filelab-worker || return 1
  grep -E '^(MAX_CONCURRENCY|JOB_TIMEOUT_MS|TEST_DELAY_MS)=' /etc/filelab.env
}

# mainpid [служба] — PID главного процесса службы (по умолчанию обработчика)
mainpid() { systemctl show -p MainPID --value "${1:-filelab-worker}"; }

# childpid — PID дочернего процесса обработки последнего начатого задания (из журнала обработчика)
childpid() {
  sudo journalctl -u filelab-worker --no-pager -o cat | grep '"event":"job.started"' | tail -1 \
    | node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).pid)'
}

# joblog ID — все записи журнала (API и обработчика) по одному заданию
joblog() { sudo journalctl -u filelab-api -u filelab-worker --no-pager -o cat | grep "$1"; }
