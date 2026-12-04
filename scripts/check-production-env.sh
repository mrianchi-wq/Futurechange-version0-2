#!/usr/bin/env bash
set -Eeuo pipefail

fail() { echo "Production environment check failed: $1" >&2; exit 1; }
require_value() {
  local name="$1"
  [[ -n "\${!name:-}" ]] || fail "$name is required"
}

require_value NODE_ENV
[[ "$NODE_ENV" == "production" ]] || fail "NODE_ENV must be production"
require_value DATABASE_URL
[[ "$DATABASE_URL" =~ ^postgres(ql)?:// ]] || fail "DATABASE_URL must use PostgreSQL"
require_value PG_SSL_MODE
[[ "$PG_SSL_MODE" == "require" || "$PG_SSL_MODE" == "verify-full" ]] || fail "PG_SSL_MODE must require TLS"
if [[ "$PG_SSL_MODE" == "verify-full" ]]; then
  require_value DATABASE_CA_PATH
  [[ -r "$DATABASE_CA_PATH" && -s "$DATABASE_CA_PATH" ]] || fail "DATABASE_CA_PATH must point to a readable CA bundle"
fi

require_value ALLOWED_ORIGINS
IFS=',' read -r -a origins <<< "$ALLOWED_ORIGINS"
(("\${#origins[@]}" > 0)) || fail "ALLOWED_ORIGINS must contain at least one origin"
for origin in "\${origins[@]}"; do
  [[ "$origin" =~ ^https://[^/[:space:]]+$ ]] || fail "ALLOWED_ORIGINS entries must be exact HTTPS origins without paths"
done

require_value TRUST_PROXY
[[ "$TRUST_PROXY" =~ ^[0-9]+$ ]] || fail "TRUST_PROXY must be an explicit numeric hop count"
require_value OWNER_SETUP_TOKEN
(("\${#OWNER_SETUP_TOKEN}" >= 32)) || fail "OWNER_SETUP_TOKEN must contain at least 32 characters"

require_value EMAIL_DELIVERY_WEBHOOK_URL
[[ "$EMAIL_DELIVERY_WEBHOOK_URL" =~ ^https:// ]] || fail "EMAIL_DELIVERY_WEBHOOK_URL must use HTTPS"
require_value SMS_DELIVERY_WEBHOOK_URL
[[ "$SMS_DELIVERY_WEBHOOK_URL" =~ ^https:// ]] || fail "SMS_DELIVERY_WEBHOOK_URL must use HTTPS"

if [[ -n "\${PG_POOL_MAX:-}" ]]; then
  [[ "$PG_POOL_MAX" =~ ^[1-9][0-9]*$ ]] || fail "PG_POOL_MAX must be a positive integer"
fi

echo "Production environment preflight passed. Secret values were not displayed."
