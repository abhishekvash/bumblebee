#!/usr/bin/env sh
# Consistent Bumblebee backup: snapshots SQLite via read-only VACUUM INTO inside /data/run (0700,
# unreadable by bbtool), then streams the snapshot plus /data/auth and /data/atlas into a local
# 0600 tarball.
#
# WARNING: This archive is PLAINTEXT — it contains OAuth subscription tokens (/data/auth) and PR
# review conversations (bumblebee.sqlite). Encrypt it (e.g. age, restic, gpg) before transferring
# it off-host. /data/ocr-home is not included; re-run `ocr auth login` after a restore.
#
# Usage (cron-safe — no % escaping needed):
#   0 3 * * * /path/to/bumblebee/deploy/backup.sh
# Optional env vars:
#   COMPOSE_CMD="docker compose"  (or "podman compose")
#   BB_BACKUP_DIR="./backups"
#   BB_BACKUP_RETENTION_DAYS=14

set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$SCRIPT_DIR/.."

COMPOSE_CMD=${COMPOSE_CMD:-docker compose}
BACKUP_DIR=${BB_BACKUP_DIR:-./backups}
RETENTION_DAYS=${BB_BACKUP_RETENTION_DAYS:-14}
STAMP=$(date +%Y-%m-%dT%H%M%SZ)
STAGE=/data/run/bumblebee-backup.sqlite
OUT="$BACKUP_DIR/bumblebee-$STAMP.tar.gz"
TMP="$OUT.tmp"

mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

cleanup() {
	rm -f "$TMP"
	# shellcheck disable=SC2086
	$COMPOSE_CMD exec -T bumblebee rm -f "$STAGE" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# Single read-only transaction snapshot (no write-restart loop, never writes to live SQLite).
# shellcheck disable=SC2086
$COMPOSE_CMD exec -T bumblebee node -e '
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const stage = process.argv[1];
rmSync(stage, { force: true });
const db = new DatabaseSync("/data/bumblebee.sqlite", { readOnly: true });
try {
  db.exec(`VACUUM INTO '\''${stage}'\''`);
} finally {
  db.close();
}
' "$STAGE"

# Stream via tar over exec -T (works under both docker compose and podman compose without `compose cp`).
# shellcheck disable=SC2086
$COMPOSE_CMD exec -T bumblebee sh -eu -c '
items="run/bumblebee-backup.sqlite"
[ -d /data/auth ] && items="$items auth"
[ -d /data/atlas ] && items="$items atlas"
# shellcheck disable=SC2086
exec tar -C /data -czf - $items
' > "$TMP"

chmod 0600 "$TMP"
mv "$TMP" "$OUT"

if [ "$RETENTION_DAYS" -gt 0 ] 2>/dev/null; then
	find "$BACKUP_DIR" -maxdepth 1 -type f -name 'bumblebee-*.tar.gz' -mtime "+$RETENTION_DAYS" -delete
fi

printf 'Backup written (plaintext — encrypt before off-host transfer): %s\n' "$OUT"
