#!/usr/bin/env bash
# Deploy the vault and its contracts from a local build, then check the result onchain.
#
# Usage:
#   deployment/vault-deploy.sh PARAMS_FILE            deploy, then verify
#   deployment/vault-deploy.sh --verify RECORD_FILE   verify a deployment again
#
# Environment:
#   DEPLOYER            stellar-cli identity that signs. It must hold no vault role,
#                       unless the params make it the admin (testnet rehearsal), or
#                       the vault reads the test oracle of this deployment (test vault).
#   STELLAR_BIN         stellar-cli to use (default: stellar). Version 28.1.0 or later
#                       is necessary for a call that touches an Aquarius testnet pool.
#   STELLAR_CONFIG_DIR  config folder of the identities (optional).
#   RPC_URL             RPC server (default: rpc_url of the params file).
#   WASM_DIR            folder of the local build (default: wasm_dir of the params file).
#   RECORD_FILE         file for the deployment record (default: no file).
#
# Order: Aquarius adapter, Soroswap adapter, test router, test oracle (each only when
# the params name it), then the vault. After the deployment the script reads each
# getter and each constructor event, and compares the onchain wasm hash of each
# contract with the sha256 of the local file. A failed deploy or send stops the
# script. A difference does not stop it: the script counts it, skips the seed
# deposit and the admin steps, and ends with RESULT: FAIL and exit code 1.
#
# The script never needs the admin key. A step that needs the admin is printed as a
# command for the signers. Only when the admin address is the deployer address does
# the script run the step itself.

set -euo pipefail

STELLAR=${STELLAR_BIN:-stellar}
export STELLAR_NO_CACHE=true
ROOT=$(cd "$(dirname "$0")/.." && pwd)

fail_count=0
note() { printf '%s\n' "$*" >&2; }
die() { note "STOP: $*"; exit 1; }
check() { # name, expected, got. An empty value is a read that failed: it never passes.
  if [ -n "$3" ] && [ "$2" = "$3" ]; then
    printf 'ok    %-34s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-34s expected %s, got %s\n' "$1" "$2" "$3"
    fail_count=$((fail_count + 1))
  fi
}

passphrase_of() {
  case "$1" in
    testnet) echo "Test SDF Network ; September 2015" ;;
    mainnet | public) echo "Public Global Stellar Network ; September 2015" ;;
    *) return 1 ;;
  esac
}

# Stop unless the RPC server answers with the passphrase of the network in the params.
check_network() {
  local want got
  want=$(passphrase_of "$NETWORK") || die "unknown network \"$NETWORK\" in the params"
  [ "$PASSPHRASE" = "$want" ] || die "network_passphrase of the params is not the one of $NETWORK"
  got=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 20 -X POST -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}' "$RPC" | jq -r '.result.passphrase // empty') ||
    die "the RPC server $RPC does not answer"
  [ "$got" = "$want" ] || die "the RPC server $RPC has the passphrase \"$got\", not the one of $NETWORK"
  note "network: $NETWORK, RPC $RPC, passphrase checked"
}

# stellar-cli with the network options. The options go before "--", because the
# words after "--" are the arguments of the contract function.
cli() {
  local pre=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do
    pre+=("$1")
    shift
  done
  if [ -n "${STELLAR_CONFIG_DIR:-}" ]; then
    pre+=(--config-dir "$STELLAR_CONFIG_DIR")
  fi
  "$STELLAR" "${pre[@]}" --rpc-url "$RPC" --network-passphrase "$PASSPHRASE" "$@"
}
key_address() { # identity name
  if [ -n "${STELLAR_CONFIG_DIR:-}" ]; then
    "$STELLAR" keys address "$1" --config-dir "$STELLAR_CONFIG_DIR"
  else
    "$STELLAR" keys address "$1"
  fi
}

# Read-only call. Prints the JSON value. The source of a read signs nothing.
view() { # id, function, args...
  local id=$1
  shift
  cli contract invoke --id "$id" --source "$DEPLOYER" --send=no -- "$@" 2>/dev/null
}

# Signed call. Sets SENT_TX. Stops the script unless the network reports SUCCESS.
# Do not call it in a command substitution: a stop in a subshell does not stop the script.
send() { # id, function, args...
  local id=$1 out
  shift
  out=$(cli contract invoke --id "$id" --source "$DEPLOYER" --send=yes -- "$@" 2>&1) ||
    die "$1 on $id failed: $(printf '%s' "$out" | grep -v -i secret | tail -3)"
  SENT_TX=$(printf '%s' "$out" | grep -o 'Signing transaction: [0-9a-f]\{64\}' | tail -1 | cut -d' ' -f3) || true
  [ -n "$SENT_TX" ] || die "$1 on $id gave no transaction hash"
  [ "$(tx_status "$SENT_TX")" = "SUCCESS" ] || die "transaction $SENT_TX ($1 on $id) is not SUCCESS"
}

tx_status() { # hash. Asks up to 6 times, 5 s apart, while the answer is not final.
  local status=UNKNOWN i
  for i in 1 2 3 4 5 6; do
    status=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 20 -X POST -H 'Content-Type: application/json' \
      -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":{\"hash\":\"$1\"}}" "$RPC" 2>/dev/null |
      jq -r '.result.status // "UNKNOWN"' 2>/dev/null) || status=UNKNOWN
    case "$status" in SUCCESS | FAILED) break ;; esac
    [ "$i" -lt 6 ] && sleep 5
  done
  echo "$status"
}

local_sha() { shasum -a 256 "$WASM_DIR/$1" | cut -d' ' -f1; }

# The wasm hash of the code that a contract runs, from the code fetched onchain.
onchain_sha() { # id
  local tmp
  tmp=$(mktemp)
  cli contract fetch --id "$1" --out-file "$tmp" >/dev/null 2>&1 || {
    rm -f "$tmp"
    echo "fetch-failed"
    return
  }
  shasum -a 256 "$tmp" | cut -d' ' -f1
  rm -f "$tmp"
}

# Deploy one wasm file. Sets DEPLOYED_ID and DEPLOYED_TX.
deploy() { # wasm file, constructor args...
  local file=$1 out
  shift
  out=$(cli contract deploy --wasm "$WASM_DIR/$file" --source "$DEPLOYER" -- "$@" 2>&1) ||
    die "deploy of $file failed: $(printf '%s' "$out" | grep -v -i secret | tail -3)"
  DEPLOYED_ID=$(printf '%s\n' "$out" | grep -o '^C[A-Z2-7]\{55\}$' | tail -1) || true
  DEPLOYED_TX=$(printf '%s' "$out" | grep -o 'Signing transaction: [0-9a-f]\{64\}' | tail -1 | cut -d' ' -f3) || true
  [ -n "$DEPLOYED_ID" ] && [ -n "$DEPLOYED_TX" ] || die "deploy of $file gave no contract id"
  [ "$(tx_status "$DEPLOYED_TX")" = "SUCCESS" ] || die "deploy transaction $DEPLOYED_TX of $file is not SUCCESS"
  note "deployed $file: $DEPLOYED_ID (transaction $DEPLOYED_TX)"
}

# Replace "@name" placeholders with the ids of this deployment.
resolve() { # json
  jq -c --argjson ids "$IDS" 'walk(if type == "string" and startswith("@") then ($ids[.[1:]] // error("no id for " + .)) else . end)' <<<"$1"
}
# Numbers as strings, keys sorted: one form for a compare.
canon() { jq -S -c 'walk(if type == "number" then tostring else . end)' <<<"$1"; }

# --------------------------------------------------------------------------
# Inputs
# --------------------------------------------------------------------------

MODE=deploy
if [ "${1:-}" = "--verify" ]; then
  MODE=verify
  RECORD_IN=${2:?usage: vault-deploy.sh --verify RECORD_FILE}
  PARAMS_JSON=$(jq -c '.params' "$RECORD_IN")
  IDS=$(jq -c '.ids' "$RECORD_IN")
  TXS=$(jq -c '.transactions' "$RECORD_IN")
else
  PARAMS_FILE=${1:?usage: vault-deploy.sh PARAMS_FILE}
  # Keys that start with "_" are notes for the reader.
  PARAMS_JSON=$(jq -c 'walk(if type == "object" then with_entries(select(.key | startswith("_") | not)) else . end)' "$PARAMS_FILE")
  IDS='{}'
  TXS='{}'
fi
: "${DEPLOYER:?set DEPLOYER to the stellar-cli identity that signs}"

p() { jq -r "$1" <<<"$PARAMS_JSON"; }
pj() { jq -c "$1" <<<"$PARAMS_JSON"; }
NETWORK=$(p .network)
PASSPHRASE=$(p .network_passphrase)
RPC=${RPC_URL:-$(p .rpc_url)}
WASM_DIR=${WASM_DIR:-$ROOT/$(p .wasm_dir)}
check_network

note "stellar-cli: $("$STELLAR" --version | head -1)"
DEPLOYER_ADDR=$(key_address "$DEPLOYER" 2>/dev/null) || die "no identity \"$DEPLOYER\""
note "deployer: $DEPLOYER_ADDR"

wasm_of() {
  case "$1" in
    vault) echo strategy_vault.wasm ;;
    *) echo "$1.wasm" ;;
  esac
}
ORDER="aquarius_adapter soroswap_adapter test_router test_oracle vault"
SHA='{}'
sha_of() { jq -r --arg k "$1" '.[$k]' <<<"$SHA"; }
for key in $ORDER; do
  [ "$(p ".$key // empty | type")" = "object" ] || continue
  file=$(wasm_of "$key")
  [ -f "$WASM_DIR/$file" ] || die "no local build $WASM_DIR/$file"
  SHA=$(jq -c --arg k "$key" --arg v "$(local_sha "$file")" '. + {($k): $v}' <<<"$SHA")
  pinned=$(p ".expected_wasm_sha256.$key // empty")
  if [ -n "$pinned" ] && [ "$pinned" != "$(sha_of "$key")" ]; then
    die "local $file has sha256 $(sha_of "$key"), the params pin $pinned"
  fi
  note "local $file: sha256 $(sha_of "$key")"
done

# --------------------------------------------------------------------------
# Deployment
# --------------------------------------------------------------------------

add_id() { IDS=$(jq -c --arg k "$1" --arg v "$2" '. + {($k): $v}' <<<"$IDS"); }
add_tx() { TXS=$(jq -c --arg k "$1" --arg v "$2" '. + {($k): $v}' <<<"$TXS"); }

if [ "$MODE" = deploy ]; then
  if [ "$(p '.aquarius_adapter | type')" = object ]; then
    deploy aquarius_adapter.wasm --pool "$(p .aquarius_adapter.pool)"
    add_id aquarius_adapter "$DEPLOYED_ID"
    add_tx aquarius_adapter "$DEPLOYED_TX"
  fi
  if [ "$(p '.soroswap_adapter | type')" = object ]; then
    deploy soroswap_adapter.wasm --router "$(p .soroswap_adapter.router)"
    add_id soroswap_adapter "$DEPLOYED_ID"
    add_tx soroswap_adapter "$DEPLOYED_TX"
  fi
  if [ "$(p '.test_router | type')" = object ]; then
    deploy test_router.wasm
    add_id test_router "$DEPLOYED_ID"
    add_tx test_router "$DEPLOYED_TX"
    m=$(resolve "$(pj .test_router.market)")
    send "$DEPLOYED_ID" set_market --base "$(jq -r .base <<<"$m")" \
      --risky "$(jq -r .risky <<<"$m")" --price_bps "$(jq -r .price_bps <<<"$m")" \
      --slippage_bps "$(jq -r .slippage_bps <<<"$m")"
    add_tx test_router_market "$SENT_TX"
  fi
  if [ "$(p '.test_oracle | type')" = object ]; then
    deploy test_oracle.wasm
    add_id test_oracle "$DEPLOYED_ID"
    add_tx test_oracle "$DEPLOYED_TX"
    q=$(pj .test_oracle.default_quote)
    send "$DEPLOYED_ID" set --price "$(jq -r .price <<<"$q")" \
      --age "$(jq -r .age <<<"$q")" --history "$(jq -r .history <<<"$q")"
    add_tx test_oracle_default "$SENT_TX"
    for sym in $(p '.test_oracle.symbol_quotes // {} | keys[]'); do
      q=$(pj ".test_oracle.symbol_quotes.$sym")
      send "$DEPLOYED_ID" set_symbol --symbol "$sym" --price "$(jq -r .price <<<"$q")" \
        --age "$(jq -r .age <<<"$q")" --history "$(jq -r .history <<<"$q")"
      add_tx "test_oracle_$sym" "$SENT_TX"
    done
  fi
  CONFIG=$(resolve "$(pj .vault.config)")
  deploy strategy_vault.wasm --admin "$(p .vault.admin)" --asset "$(p .vault.asset)" \
    --operator "$(p .vault.operator)" --guardian "$(p .vault.guardian)" \
    --fee_recipient "$(p .vault.fee_recipient)" --name "$(p .vault.name)" --symbol "$(p .vault.symbol)" \
    --config "$CONFIG" --deposit_cap "$(p .vault.deposit_cap)"
  add_id vault "$DEPLOYED_ID"
  add_tx vault "$DEPLOYED_TX"
fi

VAULT=$(jq -r .vault <<<"$IDS")
CONFIG=$(resolve "$(pj .vault.config)")

# --------------------------------------------------------------------------
# Verification: code, getters, constructor events
# --------------------------------------------------------------------------

echo
echo "== code: onchain wasm hash against the local build"
for key in $ORDER; do
  id=$(jq -r --arg k "$key" '.[$k] // empty' <<<"$IDS")
  [ -n "$id" ] || continue
  check "$key wasm hash" "$(sha_of "$key")" "$(onchain_sha "$id")"
done

echo "== adapters and test contracts"
if [ -n "$(jq -r '.aquarius_adapter // empty' <<<"$IDS")" ]; then
  a=$(jq -r .aquarius_adapter <<<"$IDS")
  pool=$(p .aquarius_adapter.pool)
  check "aquarius_adapter pool()" "\"$pool\"" "$(view "$a" pool)"
  check "aquarius_adapter tokens()" "$(view "$pool" get_tokens | jq -c .)" "$(view "$a" tokens | jq -c .)"
fi
if [ -n "$(jq -r '.soroswap_adapter // empty' <<<"$IDS")" ]; then
  check "soroswap_adapter router()" "\"$(p .soroswap_adapter.router)\"" "$(view "$(jq -r .soroswap_adapter <<<"$IDS")" router)"
fi
if [ -n "$(jq -r '.test_router // empty' <<<"$IDS")" ]; then
  check "test_router market()" "$(canon "$(resolve "$(pj .test_router.market)")")" \
    "$(canon "$(view "$(jq -r .test_router <<<"$IDS")" market)")"
fi
if [ -n "$(jq -r '.test_oracle // empty' <<<"$IDS")" ]; then
  check "test_oracle config()" "$(canon "$(pj .test_oracle.default_quote)")" \
    "$(canon "$(view "$(jq -r .test_oracle <<<"$IDS")" config)")"
fi

echo "== vault getters"
ASSET=$(p .vault.asset)
OFFSET=$(jq -r .decimals_offset <<<"$CONFIG")
check "get_admin" "\"$(p .vault.admin)\"" "$(view "$VAULT" get_admin)"
check "get_operator" "\"$(p .vault.operator)\"" "$(view "$VAULT" get_operator)"
check "get_guardian" "\"$(p .vault.guardian)\"" "$(view "$VAULT" get_guardian)"
check "get_fee_recipient" "\"$(p .vault.fee_recipient)\"" "$(view "$VAULT" get_fee_recipient)"
check "get_pending_admin" "null" "$(view "$VAULT" get_pending_admin)"
check "asset" "\"$ASSET\"" "$(view "$VAULT" asset)"
check "name" "$(pj .vault.name)" "$(view "$VAULT" name)"
check "symbol" "$(pj .vault.symbol)" "$(view "$VAULT" symbol)"
check "decimals" "$(($(view "$ASSET" decimals) + OFFSET))" "$(view "$VAULT" decimals)"
check "get_config" "$(canon "$CONFIG")" "$(canon "$(view "$VAULT" get_config)")"
check "get_deposit_cap" "$(p .vault.deposit_cap)" "$(view "$VAULT" get_deposit_cap | tr -d '"')"
check "code_locked" "false" "$(view "$VAULT" code_locked)"
check "paused" "false" "$(view "$VAULT" paused)"
# These values move with the first deposit: the entry fee raises the high water mark.
if [ "$MODE" = deploy ]; then
  check "get_high_water_mark" "$(echo "10^14 / 10^$OFFSET" | bc)" "$(view "$VAULT" get_high_water_mark | tr -d '"')"
  check "total_supply" "0" "$(view "$VAULT" total_supply | tr -d '"')"
  check "get_nonce" "0" "$(view "$VAULT" get_nonce)"
  check "get_epoch active" "false" "$(view "$VAULT" get_epoch | jq -r .active)"
fi

echo "== vault constructor events (transaction $(jq -r .vault <<<"$TXS"))"
EVENTS=$(cli tx fetch events --hash "$(jq -r .vault <<<"$TXS")" --output json 2>/dev/null) || die "cannot read the events of the deploy transaction"
# One line for each event of the vault: [topics, data], decoded.
VAULT_EVENTS=$(jq -c --arg v "$VAULT" '
  [.contract_events | .. | objects | select(has("contract_id") and .contract_id == $v and has("body"))
   | .body.v0 | [[.topics[] | (.symbol // .address // .)], .data]]' <<<"$EVENTS")
ev() { jq -c --arg t "$1" --arg u "$2" '[.[] | select(.[0][0] == $t and .[0][1] == $u)] | .[0][1] // "missing"' <<<"$VAULT_EVENTS"; }
check "event count" "6" "$(jq length <<<"$VAULT_EVENTS")"
for role in admin operator guardian fee_recipient; do
  want=$(jq -c -n --arg a "$(p ".vault.$role")" '{"vec": ["void", {"address": $a}]}')
  check "event role_set $role" "$(canon "$want")" "$(canon "$(ev role_set "$role")")"
done
check "event config topic admin" "true" "$(jq --arg a "$(p .vault.admin)" '[.[] | select(.[0][0] == "config" and .[0][1] == $a)] | length == 1' <<<"$VAULT_EVENTS")"
CONFIG_EVENT=$(jq -c '[.[] | select(.[0][0] == "config")] | .[0][1] // "missing"' <<<"$VAULT_EVENTS")
check "event config data" "$(canon "$CONFIG")" "$(canon "$(jq -c 'def plain: if type == "object" and has("map") then (.map | map({(.key | plain | tostring): (.val | plain)}) | add) elif type == "object" and has("vec") then (.vec | map(plain)) elif type == "object" and (keys | length) == 1 then (to_entries[0].value | plain) else . end; plain' <<<"$CONFIG_EVENT")")"
cap_event=$(jq -c '[.[] | select(.[0][0] == "deposit_cap")] | .[0][1] // "missing"' <<<"$VAULT_EVENTS")
check "event deposit_cap" "$(canon "$(jq -c -n --arg c "$(p .vault.deposit_cap)" '{"vec": ["void", {"i128": $c}]}')")" "$(canon "$cap_event")"

echo "== roles of the deployer"
ADMIN=$(p .vault.admin)
# A test vault reads the test oracle of this deployment. A product vault cannot.
TEST_VAULT=no
if [ "$(p '.test_oracle | type')" = object ] && [ "$(p .vault.config.reflector_id)" = "@test_oracle" ]; then
  TEST_VAULT=yes
fi
if [ "$TEST_VAULT" = yes ]; then
  echo "note  test vault (test oracle of this deployment): the deployer may hold each role"
else
  for role in operator guardian fee_recipient; do
    [ "$(p ".vault.$role")" != "$DEPLOYER_ADDR" ] || check "deployer is not $role" "no role" "$role"
  done
  if [ "$ADMIN" = "$DEPLOYER_ADDR" ]; then
    echo "note  the deployer is the admin: the params ask for it (testnet rehearsal only)"
    [ "$NETWORK" = testnet ] || check "deployer is not admin on $NETWORK" "no role" "admin"
  fi
fi

# --------------------------------------------------------------------------
# Seed deposit and the admin steps
# --------------------------------------------------------------------------

if [ "$MODE" = deploy ] && [ "$fail_count" -eq 0 ]; then
  SEED=$(p '.seed_deposit.amount // empty')
  if [ -n "$SEED" ]; then
    echo "== seed deposit"
    send "$VAULT" deposit --from "$DEPLOYER_ADDR" --assets "$SEED" --receiver "$(p .seed_deposit.receiver)"
    add_tx seed_deposit "$SENT_TX"
    check "seed shares of the receiver > 0" "true" "$([ "$(view "$VAULT" balance --id "$(p .seed_deposit.receiver)" | tr -d '"')" -gt 0 ] && echo true || echo false)"
    check "total_assets after the seed" "$SEED" "$(view "$VAULT" total_assets | tr -d '"')"
  fi
  for step in $(p '.admin_steps // [] | .[]'); do
    if [ "$ADMIN" = "$DEPLOYER_ADDR" ]; then
      echo "== admin step $step (the deployer is the admin)"
      send "$VAULT" "$step"
      add_tx "admin_$step" "$SENT_TX"
    else
      net=$(printf -- '--rpc-url %q --network-passphrase %q' "$RPC" "$PASSPHRASE")
      echo "== admin step $step: the admin signs it. The script does not run it."
      echo "   1. Build the transaction and simulate it (no key is necessary):"
      printf '   %q contract invoke --id %s --source %s %s --build-only -- %s > %s.xdr\n' \
        "$STELLAR" "$VAULT" "$ADMIN" "$net" "$step" "$step"
      printf '   %q tx simulate --source-account %s %s %s.xdr > %s.sim.xdr\n' "$STELLAR" "$ADMIN" "$net" "$step" "$step"
      echo "   2. Each signer checks the transaction and signs it with its own tool, for example:"
      printf '   %q tx decode %s.sim.xdr\n' "$STELLAR" "$step"
      printf '   %q tx sign --sign-with-key SIGNER %s %s.sim.xdr > %s.signed.xdr\n' "$STELLAR" "$net" "$step" "$step"
      echo "   3. Send the transaction when it holds the signatures of the threshold:"
      printf '   %q tx send %s %s.signed.xdr\n' "$STELLAR" "$net" "$step"
    fi
  done
  if [ -n "$(jq -r '.admin_start_epoch // empty' <<<"$TXS")" ]; then
    check "get_epoch active after start_epoch" "true" "$(view "$VAULT" get_epoch | jq -r .active)"
  fi
fi

# --------------------------------------------------------------------------
# Record
# --------------------------------------------------------------------------

RECORD=$(jq -n --argjson params "$PARAMS_JSON" --argjson ids "$IDS" --argjson txs "$TXS" \
  --arg deployer "$DEPLOYER_ADDR" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg cli "$("$STELLAR" --version | head -1)" \
  --argjson sha "$SHA" \
  '{checked_at: $at, deployer: $deployer, stellar_cli: $cli, ids: $ids, wasm_sha256: $sha, transactions: $txs, params: $params}')
if [ -n "${RECORD_FILE:-}" ] && [ "$MODE" = deploy ]; then
  printf '%s\n' "$RECORD" | jq . >"$RECORD_FILE"
  note "record: $RECORD_FILE"
fi
echo
echo "ids: $(jq -c . <<<"$IDS")"
if [ "$fail_count" -gt 0 ]; then
  echo "RESULT: FAIL ($fail_count differences)"
  exit 1
fi
echo "RESULT: PASS"
