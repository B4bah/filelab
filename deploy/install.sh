#!/usr/bin/env bash
# Установка и обновление filelab на Ubuntu.
# Запуск из корня репозитория:  sudo bash deploy/install.sh
# Скрипт можно запускать повторно: каждый запуск полностью заменяет каталог выпуска.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OPT=/opt/filelab
WWW=/var/www/filelab
DATA=/var/lib/filelab
ENVFILE=/etc/filelab.env
NODE=/usr/local/bin/node
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

say() { printf '\n== %s\n' "$*"; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

# ---------- проверки ----------
[ "$(id -u)" -eq 0 ] || die "запусти через sudo"
[ -x "$NODE" ] || die "нет $NODE (установи Node по руководству)"
command -v npm >/dev/null || die "нет npm"
command -v nginx >/dev/null || die "не установлен nginx (sudo apt install nginx)"
command -v curl >/dev/null || die "нет curl"
# Минимум — Node.js 22.13.0: с этой версии node:sqlite доступен без флага --experimental-sqlite.
# Сам API всё ещё помечен experimental; проверяем фактическую доступность DatabaseSync.
if ! NODE_NO_WARNINGS=1 "$NODE" -e 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(":memory:"); db.prepare("SELECT 1").get(); db.close();' >/dev/null 2>&1; then
  die "нужен Node.js >=22.13.0 с доступным node:sqlite (DatabaseSync, без флага); найден $($NODE --version)"
fi

# Явный список того, что попадает в выпуск: лишнее из репозитория на сервер не уезжает
FILES=(server.mjs worker.mjs package.json package-lock.json VERSION)
for f in "${FILES[@]}" src/config.mjs processor/run.mjs public/index.html \
         deploy/filelab.env deploy/filelab-api.service deploy/filelab-worker.service deploy/nginx-filelab.conf; do
  [ -f "$SRC/$f" ] || die "в репозитории нет файла $f"
done

# ---------- сборка нового выпуска во временном каталоге ----------
say "Собираю выпуск $(cat "$SRC/VERSION")"
STAGE="$(mktemp -d /opt/.filelab-stage.XXXXXX)"   # на той же файловой системе: переименование атомарно
trap 'rm -rf "$STAGE"' EXIT
for f in "${FILES[@]}"; do cp "$SRC/$f" "$STAGE/"; done
mkdir "$STAGE/src" "$STAGE/processor"
cp "$SRC"/src/*.mjs "$STAGE/src/"
cp "$SRC"/processor/*.mjs "$STAGE/processor/"
# --omit=dev: только то, что нужно в работе; --ignore-scripts: чужие install-скрипты не запускаем
( cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null )

# Откуда взялся код: коммит Git (если это репозиторий)
COMMIT=unknown
if git -C "$SRC" rev-parse HEAD >/dev/null 2>&1; then
  COMMIT="$(git -C "$SRC" rev-parse HEAD)"
  [ -z "$(git -C "$SRC" status --porcelain)" ] || COMMIT="$COMMIT-dirty"
fi
echo "$COMMIT" > "$STAGE/COMMIT"
# SHA256 собственных файлов выпуска (без node_modules)
( cd "$STAGE" && find . -type f -not -path './node_modules/*' -print0 | sort -z | xargs -0 sha256sum ) > "$STAGE.sums"
mv "$STAGE.sums" "$STAGE/SHA256SUMS"

# ---------- пользователь и каталоги ----------
say "Пользователь и каталоги"
id filelab >/dev/null 2>&1 || useradd --system --user-group --home-dir "$DATA" --no-create-home --shell /usr/sbin/nologin filelab

DEMO=0
[ ! -e "$OPT/.infrastructure-demo" ] || DEMO=1
systemctl stop filelab-worker filelab-api 2>/dev/null || true

if [ "$DEMO" = 1 ]; then
  say "Найдена демонстрационная установка: её данные и настройки убираю в сторону"
  [ ! -d "$DATA" ] || [ -z "$(ls -A "$DATA")" ] || mv "$DATA" "$DATA.demo-$STAMP"
  [ ! -f "$ENVFILE" ] || cp -p "$ENVFILE" "$ENVFILE.demo-$STAMP"
fi
install -d -o filelab -g filelab -m 0750 "$DATA"

if [ ! -f "$ENVFILE" ] || [ "$DEMO" = 1 ]; then
  install -m 0644 -o root -g root "$SRC/deploy/filelab.env" "$ENVFILE"
else
  echo "Оставляю существующий $ENVFILE: в нём могут быть твои значения (например, MAX_CONCURRENCY)"
fi

# ---------- замена выпуска ----------
say "Заменяю $OPT"
rm -rf "$OPT.prev"
[ ! -d "$OPT" ] || mv "$OPT" "$OPT.prev"   # предыдущий выпуск остаётся для отката
mv "$STAGE" "$OPT"
trap - EXIT
chown -R root:root "$OPT"                  # код принадлежит root: служба не может переписать сама себя
chmod -R u+rwX,go+rX,go-w "$OPT"

install -d -m 0755 "$WWW"
find "$WWW" -mindepth 1 -delete
cp -r "$SRC/public/." "$WWW/"
chown -R root:root "$WWW"
chmod -R u+rwX,go+rX,go-w "$WWW"

# ---------- службы и Nginx ----------
say "Службы и Nginx"
install -m 0644 "$SRC/deploy/filelab-api.service" /etc/systemd/system/filelab-api.service
install -m 0644 "$SRC/deploy/filelab-worker.service" /etc/systemd/system/filelab-worker.service
install -m 0644 "$SRC/deploy/nginx-filelab.conf" /etc/nginx/sites-available/filelab
ln -sfn /etc/nginx/sites-available/filelab /etc/nginx/sites-enabled/filelab
rm -f /etc/nginx/sites-enabled/default
nginx -t

systemctl daemon-reload
systemctl enable filelab-api filelab-worker nginx >/dev/null 2>&1
systemctl restart filelab-api filelab-worker
systemctl reload-or-restart nginx

# ---------- проверка ----------
say "Проверка"
EXPECT="$(cat "$OPT/VERSION")"
BODY=""
for _ in $(seq 1 40); do
  BODY="$(curl -fsS http://127.0.0.1/api/health 2>/dev/null)" && break
  sleep 0.5
done
[ -n "$BODY" ] || die "API не отвечает через Nginx. Смотри: journalctl -u filelab-api -n 30 --no-pager"
echo "$BODY"
printf '%s' "$BODY" | EXPECT="$EXPECT" "$NODE" -e '
  const h = JSON.parse(require("fs").readFileSync(0, "utf8"));
  if (h.status !== "ok" || h.version !== process.env.EXPECT || h.topic !== "13") { console.error("health не совпал с ожидаемым"); process.exit(1); }
' || die "ответ /api/health не совпадает с установленной версией"

for unit in filelab-api filelab-worker nginx; do
  printf '%-16s active=%s enabled=%s\n' "$unit" "$(systemctl is-active "$unit")" "$(systemctl is-enabled "$unit")"
done
echo
echo "Версия: $EXPECT   коммит: $COMMIT"
echo "Предыдущий выпуск (для отката): $OPT.prev"
echo "Журналы:  sudo journalctl -u filelab-worker -f"
