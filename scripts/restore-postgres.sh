#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

: "${DATABASE_URL:?Set DATABASE_URL to the intended restore target}"
: "${BACKUP_PASSPHRASE_FILE:?Set BACKUP_PASSPHRASE_FILE to the protected encryption passphrase file}"
: "${BACKUP_FILE:?Set BACKUP_FILE to the encrypted .dump.gpg backup}"
: "${CONFIRM_RESTORE:?Set CONFIRM_RESTORE to the exact target database name after verifying the target}"

command -v gpg >/dev/null || { echo "gpg is required" >&2; exit 1; }
command -v pg_restore >/dev/null || { echo "pg_restore is required" >&2; exit 1; }
test -s "$BACKUP_FILE" || { echo "Backup file is missing or empty" >&2; exit 1; }
test -s "$BACKUP_PASSPHRASE_FILE" || { echo "Passphrase file is missing or empty" >&2; exit 1; }

target_db="$(psql "$DATABASE_URL" -XAtqc 'SELECT current_database()')"
if [[ "$target_db" != "$CONFIRM_RESTORE" ]]; then
  echo "Refusing restore: target database is '$target_db', confirmation was '$CONFIRM_RESTORE'." >&2
  exit 1
fi

temporary="$(mktemp)"
trap 'rm -f "$temporary"' EXIT
gpg --batch --quiet --decrypt --passphrase-file "$BACKUP_PASSPHRASE_FILE" \
  --output "$temporary" "$BACKUP_FILE"
pg_restore --list "$temporary" >/dev/null

echo "Restoring into '$target_db'. Existing conflicting objects will cause failure; no database is dropped."
pg_restore --exit-on-error --no-owner --no-acl --dbname "$DATABASE_URL" "$temporary"
echo "Restore command completed. Run application, schema, and tenant-isolation checks before reopening traffic."
