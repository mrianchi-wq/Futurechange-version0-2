#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

: "${DATABASE_URL:?Set DATABASE_URL to the database being backed up}"
: "${BACKUP_PASSPHRASE_FILE:?Set BACKUP_PASSPHRASE_FILE to a protected file containing the encryption passphrase}"

command -v pg_dump >/dev/null || { echo "pg_dump is required" >&2; exit 1; }
command -v gpg >/dev/null || { echo "gpg is required" >&2; exit 1; }
test -s "$BACKUP_PASSPHRASE_FILE" || { echo "Passphrase file is missing or empty" >&2; exit 1; }

BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
output="$BACKUP_DIR/futurechange-$timestamp.dump.gpg"
temporary="$output.tmp"
trap 'rm -f "$temporary"' EXIT

pg_dump --format=custom --no-owner --no-acl "$DATABASE_URL" |
  gpg --batch --yes --symmetric --cipher-algo AES256 \
      --passphrase-file "$BACKUP_PASSPHRASE_FILE" --output "$temporary"

test -s "$temporary"
mv "$temporary" "$output"
trap - EXIT
echo "Encrypted backup created: $output"
echo "Copy it to independent off-server storage and verify the copy."
