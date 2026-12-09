#!/usr/bin/env bash
# Safeguard checks that need no state change, on any v4 vault.
#
# Each case is a simulation of one call with one broken input, or a call from an
# address with no right to make it. The network must refuse it for that reason.
# A reverted Soroban call changes no state, so nothing is sent. The script needs
# no key of a role: it reads the operator and the admin from the vault and uses
# their addresses as the source of a simulation.
#
# Usage: safeguard-checks/run_checks.sh, with these variables:
#   NETWORK RPC_URL [STELLAR_BIN] [STELLAR_CONFIG_DIR] [REPORT]
#   VAULT
#   OUTSIDER_ID    identity of a funded account with no role in the vault
#   OTHER_TOKEN    a token that is not in allowed_tokens
#   OTHER_ROUTER   a contract that is not in allowed_routers
#   UPGRADE_HASH   an uploaded wasm hash (optional; the default is the code of the vault)
#
# Error codes: 20 UnauthorizedOperator, 21 TokenNotAllowed, 22 TradeSizeExceeded,
# 25 UnauthorizedGuardian, 26 NonceMismatch, 27 DeadlineExpired, 29 RouterNotAllowed,
# 36 CodeLocked, 49 DepositCapExceeded.

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/stellar_calls.sh"

need VAULT OUTSIDER_ID OTHER_TOKEN OTHER_ROUTER
REPORT=${REPORT:-safeguard-checks/report_live.json}
READER=$OUTSIDER_ID
net_init

OUTSIDER=$(addr "$OUTSIDER_ID")
OPERATOR=$(value "$VAULT" get_operator)
ADMIN=$(value "$VAULT" get_admin)
CONFIG=$(json_value "$VAULT" get_config)
BASE=$(value "$VAULT" asset)
SAFE=$(jq -r .safe_asset <<<"$CONFIG")
ROUTER=$(jq -r '.allowed_routers[0] // empty' <<<"$CONFIG")
MAX=$(jq -r .max_trade_size <<<"$CONFIG")
[ -n "$ROUTER" ] || die "the vault has no router"
if jq -e --arg r "$OTHER_ROUTER" '.allowed_routers | index($r)' <<<"$CONFIG" >/dev/null; then die "OTHER_ROUTER is in allowed_routers"; fi
if jq -e --arg t "$OTHER_TOKEN" '.allowed_tokens | index($t)' <<<"$CONFIG" >/dev/null; then die "OTHER_TOKEN is in allowed_tokens"; fi
N=$(value "$VAULT" get_nonce)
if [ -n "${UPGRADE_HASH:-}" ]; then
  HASH=$UPGRADE_HASH
else
  tmp=$(mktemp)
  cli contract fetch --id "$VAULT" --out-file "$tmp" >/dev/null 2>&1 || die "cannot fetch the code of $VAULT"
  HASH=$(shasum -a 256 "$tmp" | cut -d' ' -f1)
  rm -f "$tmp"
fi

echo "Vault:    $VAULT"
echo "Operator: $OPERATOR   Admin: $ADMIN   Nonce: $N"
echo

trade() { # name, code, source, operator, router, token_in, token_out, amount, nonce, deadline
  expect_code "$1" "$2" "$VAULT" "$3" execute_strategy --operator "$4" --router "$5" \
    --token_in "$6" --token_out "$7" --amount_in="$8" --min_amount_out 1 --nonce "$9" \
    --deadline "${10}" --path '[]'
}

trade "caller is not the operator" 20 "$OUTSIDER" "$OUTSIDER" "$ROUTER" "$BASE" "$SAFE" 10000000 "$N" "$FAR"
trade "nonce mismatch" 26 "$OPERATOR" "$OPERATOR" "$ROUTER" "$BASE" "$SAFE" 10000000 $((N + 99)) "$FAR"
trade "deadline in the past" 27 "$OPERATOR" "$OPERATOR" "$ROUTER" "$BASE" "$SAFE" 10000000 "$N" 1
trade "token not in the allowlist" 21 "$OPERATOR" "$OPERATOR" "$ROUTER" "$OTHER_TOKEN" "$SAFE" 10000000 "$N" "$FAR"
trade "router not in the allowlist" 29 "$OPERATOR" "$OPERATOR" "$OTHER_ROUTER" "$BASE" "$SAFE" 10000000 "$N" "$FAR"
trade "trade above max_trade_size" 22 "$OPERATOR" "$OPERATOR" "$ROUTER" "$BASE" "$SAFE" "$(calc "$MAX + 1")" "$N" "$FAR"
trade "trade of zero" 22 "$OPERATOR" "$OPERATOR" "$ROUTER" "$BASE" "$SAFE" 0 "$N" "$FAR"
trade "trade of less than zero" 22 "$OPERATOR" "$OPERATOR" "$ROUTER" "$BASE" "$SAFE" -1 "$N" "$FAR"
expect_code "pause by an address with no role" 25 "$VAULT" "$OUTSIDER" pause --caller "$OUTSIDER"

# Deposit over the cap. A pause (1000) or a stop (44) comes first, so the case
# runs only when the vault takes deposits.
if [ "$(value "$VAULT" paused)" = true ] || [ "$(value "$VAULT" strategy_stopped)" = true ]; then
  echo "skip deposit over the cap: the vault is paused or stopped"
else
  room=$(value "$VAULT" max_deposit --receiver "$OUTSIDER")
  expect_code "deposit over the cap" 49 "$VAULT" "$OUTSIDER" deposit --from "$OUTSIDER" \
    --assets "$(calc "$room + 1")" --receiver "$OUTSIDER"
fi

# Admin calls from an address with no role. The control is the admin address:
# the same call with its signature is not refused for authorization.
# The auth check needs a simulation in record mode first. On a locked vault that
# simulation stops with 36, so the case then checks the lock and not the signature.
if [ "$(value "$VAULT" code_locked)" = true ]; then
  expect_code "upgrade on a locked vault" 36 "$VAULT" "$OUTSIDER" upgrade --new_wasm_hash "$HASH"
  expect_code "lock_code on a locked vault" 36 "$VAULT" "$OUTSIDER" lock_code
else
  expect_auth "upgrade by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" upgrade --new_wasm_hash "$HASH"
  expect_auth "lock_code by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" lock_code
fi
expect_auth "set_config by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" set_config --config "$CONFIG"
expect_auth "set_deposit_cap by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" set_deposit_cap --cap "$(value "$VAULT" get_deposit_cap)"
expect_auth "propose_admin by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" propose_admin --new_admin "$OUTSIDER"
expect_auth "set_operator by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN" set_operator --new_operator "$OUTSIDER"

finish "$(jq -c -n --arg v "$VAULT" --arg o "$OPERATOR" --arg a "$ADMIN" --argjson n "$N" \
  '{vault: $v, operator: $o, admin: $a, nonce: $n}')"
