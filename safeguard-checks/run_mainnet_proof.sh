#!/usr/bin/env bash
# Proof of grant criterion D7.4: slippage bounds, allowlists and floor checks on
# one network. One report, two parts.
#
# Part 1, on the product vault: simulations only. Nothing is sent, and no key of a
# role of the product vault is necessary. Each refusal is a simulation that must
# fail with its exact error code. An admin call from another account must fail on
# the signature in enforce mode, pass with the admin address as the source, and
# ask for the signature of the admin address only.
#
# Part 2, on a test vault: the proof account deploys a test vault that runs the
# code of the product vault (the onchain wasm hashes must be equal), with a test
# oracle, a test router and a test safe asset that it issues itself. It holds each
# role, runs the staged scenarios, exits the vault in full, takes the XLM out of
# the test router, and merges its account into RETURN_TO.
#
# Usage: safeguard-checks/run_mainnet_proof.sh [options]
#   --id NAME              or PROOF_ID: stellar-cli identity of the throwaway account
#   --rpc-url URL          or RPC_URL (default: rpc_url of the params)
#   --product-vault ID     or PRODUCT_VAULT
#   --return-to G...       or RETURN_TO: the account that gets the XLM at the end
#   --params FILE          or PARAMS_FILE (default: deployment/vault-params.mainnet-proof.json)
#   --part1-only           part 1 only: sends nothing. Needs OTHER_TOKEN and OTHER_ROUTER.
#   --recover STATE_FILE   exit the test vault of a stopped run and merge the account
# Other variables: STELLAR_BIN (28.1.0 or later), STELLAR_CONFIG_DIR, REPORT
#   (default: safeguard-checks/report_<network>.json), OUT_DIR (run files),
#   VAULT_WASM (default: the code of the product vault, fetched onchain),
#   TEST_WASM_DIR (test_router.wasm and test_oracle.wasm, default: the local build).
#
# The script holds no key. It stops when the RPC passphrase is not the one of the
# network of the params. The exit code is 1 when a case fails.

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
. "$HERE/stellar_calls.sh"

PARAMS_FILE=${PARAMS_FILE:-$ROOT/deployment/vault-params.mainnet-proof.json}
PART=${PART:-all}
RECOVER=${RECOVER:-}
while [ $# -gt 0 ]; do
  case "$1" in
    --id) PROOF_ID=$2; shift 2 ;;
    --rpc-url) RPC_URL=$2; shift 2 ;;
    --product-vault) PRODUCT_VAULT=$2; shift 2 ;;
    --return-to) RETURN_TO=$2; shift 2 ;;
    --params) PARAMS_FILE=$2; shift 2 ;;
    --part1-only) PART=1; shift ;;
    --recover) RECOVER=$2; shift 2 ;;
    *) note "STOP: unknown argument $1"; exit 2 ;;
  esac
done

# --------------------------------------------------------------------------
# Inputs and network
# --------------------------------------------------------------------------

[ -f "$PARAMS_FILE" ] || { note "STOP: no params file $PARAMS_FILE"; exit 2; }
PARAMS=$(jq -c . "$PARAMS_FILE")
pp() { jq -r "$1" <<<"$PARAMS"; }
NETWORK=$(pp .network)
want=$(passphrase_of "$NETWORK") || { note "STOP: unknown network \"$NETWORK\" in the params"; exit 2; }
[ "$(pp .network_passphrase)" = "$want" ] || { note "STOP: network_passphrase of the params is not the one of $NETWORK"; exit 2; }
RPC_URL=${RPC_URL:-$(pp .rpc_url)}
need PROOF_ID
net_init

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
REPORT=${REPORT:-$ROOT/safeguard-checks/report_$NETWORK.json}
OUT_DIR=${OUT_DIR:-${TMPDIR:-/tmp}/cushion-proof-$NETWORK-$STAMP}
mkdir -p "$OUT_DIR"
TX_LOG=$OUT_DIR/transactions.jsonl
ABORT_FILE=$OUT_DIR/abort.txt
: >>"$TX_LOG"
STATE_FILE=$OUT_DIR/state.json
note "run files: $OUT_DIR"

PROOF=$(addr "$PROOF_ID")
READER=$PROOF_ID
ONE=100000000000000    # 1.0 with 14 decimals, as Reflector quotes
DEV_UP=110000000000000 # 1.10: 10 % from a history at 1.0, over each deviation limit
WIDE_SLIPPAGE_CAP=500  # the contract limit of max_slippage_bps
TRADE=$(pp .proof.trade)                       # PARAM: risk parameter, set per deployment
SMALL=$(calc "$TRADE / 5")                     # PARAM: risk parameter, set per deployment
ROUTER_SAFE=$(pp .proof.router_test_safe)      # PARAM: risk parameter, set per deployment
FLOOR_MARGIN_BPS=$(pp .proof.floor_margin_bps) # PARAM: risk parameter, set per deployment
BAD_FILL_BPS=$(pp .proof.bad_fill_bps)         # PARAM: risk parameter, set per deployment
MIN_START=$(pp .proof.min_start_balance)       # PARAM: risk parameter, set per deployment
SAFE_CODE=$(pp .proof.test_safe_code)

rpc() { # method, params JSON
  curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 30 -X POST -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "$RPC_URL"
}
latest_ledger() { rpc getLatestLedger '{}' | jq -r '.result.sequence // empty'; }
# Native balance of an account from its ledger entry, or "none" when it does not exist.
account_balance() {
  local k
  k=$(echo "{\"account\":{\"account_id\":\"$1\"}}" | "$STELLAR" xdr encode --type LedgerKey)
  rpc getLedgerEntries "{\"keys\":[\"$k\"],\"xdrFormat\":\"json\"}" |
    jq -r 'if .result == null then "error" else (.result.entries[0].dataJson.account.balance // "none") end'
}
fee_of() { rpc getTransaction "{\"hash\":\"$1\",\"xdrFormat\":\"json\"}" | jq -r '.result.resultJson.fee_charged // 0'; }
code_hash() { # id. The sha256 of the code that the contract runs, fetched onchain.
  local tmp h
  tmp=$(mktemp)
  if cli contract fetch --id "$1" --out-file "$tmp" >/dev/null 2>&1; then
    h=$(shasum -a 256 "$tmp" | cut -d' ' -f1)
  else
    h=""
  fi
  rm -f "$tmp"
  printf '%s' "$h"
}
# A read that does not stop the script: an empty value on a failure.
soft() { # id, function, args...
  local id=$1
  shift
  sim "$id" "$READER" "$@"
  if [ "$SIM_RESULT" = ok ]; then printf '%s' "$SIM_OUT" | tr -d '"'; fi
}

# A classic or deploy transaction that the proof account signs. Returns 0 only on
# SUCCESS. Sets CLASSIC_TX and CLASSIC_OUT.
classic() { # label, stellar-cli words...
  local label=$1 out st
  shift
  out=$(cli "$@" 2>&1) || true
  CLASSIC_OUT=$out
  CLASSIC_TX=$(printf '%s' "$out" | grep -o 'Signing transaction: [0-9a-f]\{64\}' | tail -1 | cut -d' ' -f3) || true
  [ -n "$CLASSIC_TX" ] || { note "$label: no transaction ($(printf '%s' "$out" | grep -i error | head -1))"; return 1; }
  st=$(tx_status "$CLASSIC_TX")
  jq -c -n --arg t "$CLASSIC_TX" --arg f "$label" --arg r "$st" '{transaction: $t, function: $f, result: $r}' >>"$TX_LOG"
  [ "$st" = SUCCESS ]
}

# A read failure in a command substitution stops only its subshell. The file
# keeps the reason, and the end of the script counts it as a fail.
die() {
  note "STOP: $*"
  printf '%s\n' "$*" >>"$ABORT_FILE"
  exit 1
}

# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------

START_LEDGER=$(latest_ledger)
STARTED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
IDS='{}'
HASHES='{}'
EXTRA='{}'
add_id() { IDS=$(jq -c --arg k "$1" --arg v "$2" '. + {($k): $v}' <<<"$IDS"); }
add_ids() { IDS=$(jq -c --arg k "$1" --argjson v "$2" '. + {($k): $v}' <<<"$IDS"); }
add_hash() { HASHES=$(jq -c --arg k "$1" --arg v "$2" '. + {($k): $v}' <<<"$HASHES"); }
add_extra() { EXTRA=$(jq -c --arg k "$1" --argjson v "$2" '. + {($k): $v}' <<<"$EXTRA"); }

write_proof_report() { # [abort reason]
  local txs fees=0 t f n_pass n_fail result
  [ -s "$ABORT_FILE" ] && record "no read or setup step failed during the run" none "$(tr '\n' ';' <"$ABORT_FILE")"
  : >"$ABORT_FILE"
  # Deploy transactions of vault-deploy.sh, then each transaction of this script.
  txs=$( (
    if [ -f "$OUT_DIR/deploy-record.json" ]; then
      jq -c '.transactions | to_entries[] | {transaction: .value, function: ("vault-deploy.sh " + .key), result: "SUCCESS"}' "$OUT_DIR/deploy-record.json"
    fi
    cat "$TX_LOG"
  ) | jq -s -c .)
  for t in $(jq -r '.[].transaction' <<<"$txs"); do
    f=$(fee_of "$t")
    fees=$((fees + ${f:-0}))
  done
  n_pass=$(jq -s '[.[] | select(.status == "pass")] | length' "$CASES_FILE")
  n_fail=$(jq -s '[.[] | select(.status != "pass")] | length' "$CASES_FILE")
  result=PASS
  if [ "$n_fail" -gt 0 ] || [ "$n_pass" -eq 0 ] || [ -n "${1:-}" ]; then result=FAIL; fi
  mkdir -p "$(dirname "$REPORT")"
  jq -s --arg net "$NETWORK" --arg pass "$PASSPHRASE" --arg rpc "$RPC_URL" --arg cli "$("$STELLAR" --version | head -1)" \
    --arg from "$STARTED_AT" --arg to "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --arg l0 "$START_LEDGER" --arg l1 "$(latest_ledger)" --argjson ids "$IDS" --argjson hashes "$HASHES" \
    --argjson txs "$txs" --argjson fees "$fees" --argjson extra "$EXTRA" --arg aborted "${1:-}" --arg result "$result" '{
      proof: "D7.4: slippage bounds, allowlists and floor checks",
      network: $net, network_passphrase: $pass, rpc_url: $rpc, stellar_cli: $cli,
      started_at: $from, ended_at: $to,
      start_ledger: ($l0 | tonumber? // $l0), end_ledger: ($l1 | tonumber? // $l1),
      contracts: $ids, wasm_sha256: $hashes} + ($extra | del(.balances)) + {
      cases: .,
      transactions: $txs,
      totals: ({cases: length, pass: ([.[] | select(.status == "pass")] | length),
        fail: ([.[] | select(.status != "pass")] | length), sent_transactions: ($txs | length),
        fees_charged_stroops: $fees} + ($extra.balances // {}))}
      + (if $aborted == "" then {} else {aborted: $aborted} end)
      + {RESULT: $result}' "$CASES_FILE" >"$REPORT" || {
    note "cannot write the report $REPORT"
    result=FAIL
  }
  echo
  echo "pass: $n_pass  fail: $n_fail"
  note "report: $REPORT"
  echo "RESULT: $result"
  [ "$result" = PASS ]
}

# --------------------------------------------------------------------------
# Product vault: reads
# --------------------------------------------------------------------------

XLM=$(cli contract id asset --asset native 2>/dev/null) || { note "STOP: cannot derive the XLM asset contract id"; exit 2; }
add_id xlm_asset_contract "$XLM"
add_id proof_account "$PROOF"

read_product() {
  need PRODUCT_VAULT
  PV=$PRODUCT_VAULT
  PV_CONFIG=$(json_value "$PV" get_config)
  PV_ADMIN=$(value "$PV" get_admin)
  PV_OPERATOR=$(value "$PV" get_operator)
  PV_GUARDIAN=$(value "$PV" get_guardian)
  PV_FEE=$(value "$PV" get_fee_recipient)
  PV_ASSET=$(value "$PV" asset)
  PV_SAFE=$(jq -r .safe_asset <<<"$PV_CONFIG")
  PV_MAX=$(jq -r .max_trade_size <<<"$PV_CONFIG")
  PV_ROUTER=$(jq -r '.allowed_routers[0] // empty' <<<"$PV_CONFIG")
  PV_HASH=$(code_hash "$PV")
  [ -n "$PV_HASH" ] || die "cannot fetch the code of the product vault $PV"
  [ -n "$PV_ROUTER" ] || die "the product vault has no router"
  case " $PV_ADMIN $PV_OPERATOR $PV_GUARDIAN $PV_FEE " in
    *" $PROOF "*) die "the proof account holds a role in the product vault: use an account with no role" ;;
  esac
  add_id product_vault "$PV"
  add_id product_admin "$PV_ADMIN"
  add_id product_operator "$PV_OPERATOR"
  add_ids product_routers "$(jq -c .allowed_routers <<<"$PV_CONFIG")"
  add_id product_oracle "$(jq -r .reflector_id <<<"$PV_CONFIG")"
  add_hash product_vault "$PV_HASH"
  add_extra product_config "$PV_CONFIG"
  echo "Product vault: $PV  admin $PV_ADMIN  operator $PV_OPERATOR"
  echo "Product code:  $PV_HASH"
}

# --------------------------------------------------------------------------
# Part 1: simulations on the product vault
# --------------------------------------------------------------------------

auth_entries() { # id, source address, function, args...: [[address, contract, function], ...]
  local id=$1 src=$2 xdr simx
  shift 2
  xdr=$(cli contract invoke --id "$id" --source "$src" --build-only -- "$@" 2>/dev/null) || return 0
  simx=$(cli tx simulate --source-account "$src" "$xdr" 2>/dev/null) || return 0
  "$STELLAR" xdr decode --type TransactionEnvelope --output json <<<"$simx" | jq -c '
    [.tx.tx.operations[0].body.invoke_host_function.auth[]
     | [(.credentials.address.address // "source_account"),
        .root_invocation.function.contract_fn.contract_address,
        .root_invocation.function.contract_fn.function_name]]'
}

part1() {
  echo
  echo "== Part 1: simulations on the product vault (nothing is sent)"
  local n src room base_bal safe_bal t_in t_out amt p_in p_out min_out cap locked
  if jq -e --arg r "$OTHER_ROUTER" '.allowed_routers | index($r)' <<<"$PV_CONFIG" >/dev/null; then die "OTHER_ROUTER is in allowed_routers"; fi
  if jq -e --arg t "$OTHER_TOKEN" '.allowed_tokens | index($t)' <<<"$PV_CONFIG" >/dev/null; then die "OTHER_TOKEN is in allowed_tokens"; fi
  n=$(value "$PV" get_nonce)
  # The source of a trade simulation is the operator address: its authorization is
  # recorded, so each refusal below also holds for the real operator.
  src=$PV_OPERATOR
  case "$src" in G*) ;; *) src=$PROOF ;; esac
  ptrade() { # name, code, router, token_in, token_out, amount, min_out
    expect_code "$1" "$2" "$PV" "$src" execute_strategy --operator "$PV_OPERATOR" --router "$3" \
      --token_in "$4" --token_out "$5" --amount_in="$6" --min_amount_out "$7" --nonce "$n" \
      --deadline "$FAR" --path '[]'
  }
  local common="The simulation runs the deployed code of the product vault on the current ledger, with the authorization of the operator recorded, the current nonce and a far deadline."
  WHY="$common execute_strategy checks allowed_tokens before it calls a router or a token, and 21 comes only from that check. The other token is the test safe asset of this run."
  ptrade "part 1: token_in not in the allowlist" 21 "$PV_ROUTER" "$OTHER_TOKEN" "$PV_SAFE" "$TRADE" 1
  WHY="$common The token check covers token_out too."
  ptrade "part 1: token_out not in the allowlist" 21 "$PV_ROUTER" "$PV_ASSET" "$OTHER_TOKEN" "$TRADE" 1
  WHY="$common execute_strategy checks allowed_routers before any call to the router, and 29 comes only from that check. The other router is a working swap contract (the test router of this run)."
  ptrade "part 1: router not in the allowlist" 29 "$OTHER_ROUTER" "$PV_ASSET" "$PV_SAFE" "$TRADE" 1
  WHY="$common amount_in is max_trade_size + 1, read from get_config. The size check runs before the swap, and 22 comes only from that check."
  ptrade "part 1: trade above max_trade_size" 22 "$PV_ROUTER" "$PV_ASSET" "$PV_SAFE" "$(calc "$PV_MAX + 1")" 1

  # Minimum output: a real swap through the first allowed router of the vault.
  base_bal=$(soft "$PV_ASSET" balance --id "$PV")
  safe_bal=$(soft "$PV_SAFE" balance --id "$PV")
  if [ -n "$base_bal" ] && [ "$(calc "$base_bal >= $TRADE")" = 1 ]; then
    t_in=$PV_ASSET t_out=$PV_SAFE amt=$TRADE
  else
    t_in=$PV_SAFE t_out=$PV_ASSET amt=$TRADE
    if [ -n "$safe_bal" ] && [ "$(calc "$safe_bal < $TRADE")" = 1 ]; then amt=$safe_bal; fi
  fi
  [ "$(calc "$amt > $PV_MAX")" = 1 ] && amt=$PV_MAX
  p_in=$(soft "$PV" safe_price --asset "$t_in")
  p_out=$(soft "$PV" safe_price --asset "$t_out")
  WHY="$common The simulation runs a real swap of $amt units through the first allowed router of the product vault and its pool. The vault measures the change of its own balance and compares it with min_amount_out, here 10 % over the oracle value. 24 comes only from that comparison, after the swap."
  if [ -n "$p_in" ] && [ -n "$p_out" ]; then
    min_out=$(calc "$amt * $p_in / $p_out * 11 / 10 + 1")
    ptrade "part 1: realized output under min_amount_out" 24 "$PV_ROUTER" "$t_in" "$t_out" "$amt" "$min_out"
  else
    record "part 1: realized output under min_amount_out" 24 "not run: safe_price failed"
  fi

  # Deposit over the cap. A pause (1000) or a stop (44) comes first.
  room=$(soft "$PV" max_deposit --receiver "$PROOF")
  WHY="The simulation runs deposit with assets = max_deposit + 1 and the authorization of the proof account recorded. The cap check runs before the token transfer, so the source needs no balance. 49 comes only from the cap check."
  if [ "$(soft "$PV" paused)" = true ] || [ "$(soft "$PV" strategy_stopped)" != false ] || [ -z "$room" ]; then
    record "part 1: deposit over the deposit cap" 49 "not run: the vault is paused or stopped, or max_deposit failed"
  else
    expect_code "part 1: deposit over the deposit cap" 49 "$PV" "$PROOF_ID" deposit --from "$PROOF" \
      --assets "$(calc "$room + 1")" --receiver "$PROOF"
  fi

  # Admin calls from the proof account, an account with no role.
  local refused="Enforce mode: the network checks each authorization entry as for a sent transaction. The call with the proof account as the source fails with an Auth error. The same call with the admin address as the source passes, so the refusal comes from the missing admin signature and not from the call or its arguments."
  local entry="The recording simulation lists the signatures that the call needs: one entry, for the admin address, on this function of this vault. So no other account can give it."
  locked=$(soft "$PV" code_locked)
  cap=$(soft "$PV" get_deposit_cap)
  admin_case() { # function, args...
    WHY=$refused
    expect_auth "part 1: $1 by a non-admin is refused" "$PV" "$PROOF_ID" "$PV_ADMIN" "$@"
    WHY=$entry
    record "part 1: $1 asks for the admin signature only" "[[\"$PV_ADMIN\",\"$PV\",\"$1\"]]" "$(auth_entries "$PV" "$PROOF" "$@")"
  }
  if [ "$locked" = false ]; then
    admin_case upgrade --new_wasm_hash "$PV_HASH"
    admin_case lock_code
  else
    WHY="The code of the product vault is locked: upgrade fails with 36 for each caller, the admin too."
    expect_code "part 1: upgrade on a locked vault" 36 "$PV" "$PROOF_ID" upgrade --new_wasm_hash "$PV_HASH"
    WHY="The code of the product vault is locked: lock_code fails with 36 for each caller."
    expect_code "part 1: lock_code on a locked vault" 36 "$PV" "$PROOF_ID" lock_code
  fi
  admin_case set_config --config "$PV_CONFIG"
  admin_case set_deposit_cap --cap "$cap"
}

# --------------------------------------------------------------------------
# Part 2: helpers on the test vault
# --------------------------------------------------------------------------

cfg() { jq -c "$1" <<<"$BASE_CFG"; }
set_cfg() { must "$VAULT" "$PROOF_ID" set_config --config "$(cfg "$1")"; }
quote() { must "$ORACLE" "$PROOF_ID" set_symbol --symbol "$1" --price "$2" --age "$3" --history "$4"; }
quotes_at_one() {
  must "$ORACLE" "$PROOF_ID" set --price "$ONE" --age 0 --history "$ONE"
  quote "$SYM_XLM" "$ONE" 0 "$ONE"
  quote "$SYM_SAFE" "$ONE" 0 "$ONE"
}
market() { must "$ROUTER" "$PROOF_ID" set_market --base "$XLM" --risky "$TSAFE" --price_bps "$1" --slippage_bps "$2"; }
bps_for() { calc "10000 * $ONE / $1"; }
yes_no() { if [ "$(calc "$1")" = 1 ]; then echo true; else echo false; fi; }
nonce() { value "$VAULT" get_nonce; }
bal() { value "$1" balance --id "$2"; }
epoch() { json_value "$VAULT" get_epoch; }
supply() { value "$VAULT" total_supply; }
paid() { jq -r --arg t "$2" '[.[] | select(.[0] == $t) | .[1] | tonumber] | add // 0' <<<"$1"; }
trade_sim() { # name, code, token_in, token_out, amount, min_out
  expect_code "$1" "$2" "$VAULT" "$PROOF_ID" execute_strategy --operator "$PROOF" --router "$ROUTER" \
    --token_in "$3" --token_out "$4" --amount_in="$5" --min_amount_out "$6" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
trade_sent() { # name, token_in, token_out, amount, min_out
  expect_sent "$1" "$VAULT" "$PROOF_ID" execute_strategy --operator "$PROOF" --router "$ROUTER" \
    --token_in "$2" --token_out "$3" --amount_in "$4" --min_amount_out "$5" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
trade_must() { # token_in, token_out, amount, min_out
  must "$VAULT" "$PROOF_ID" execute_strategy --operator "$PROOF" --router "$ROUTER" \
    --token_in "$1" --token_out "$2" --amount_in "$3" --min_amount_out "$4" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
mint_safe() { must "$TSAFE" "$PROOF_ID" mint --to "$1" --amount "$2"; }

# Values of the test vault, read from its stored config.
load_test_vault() {
  STORED=$(json_value "$VAULT" get_config)
  [ "$(jq -r .reflector_id <<<"$STORED")" = "$ORACLE" ] || die "the oracle of $VAULT is not the test oracle"
  jq -e --arg r "$ROUTER" '.allowed_routers | index($r)' <<<"$STORED" >/dev/null || die "the test router is not a router of $VAULT"
  [ "$(jq -r .safe_asset <<<"$STORED")" = "$TSAFE" ] || die "TSAFE is not the safe asset of $VAULT"
  [ "$(value "$VAULT" get_admin)" = "$PROOF" ] || die "the proof account is not the admin of $VAULT"
  [ "$(value "$VAULT" get_operator)" = "$PROOF" ] || die "the proof account is not the operator of $VAULT"
  BASE_CFG=$STORED
  SYM_XLM=$(jq -r --arg k "$XLM" '.asset_symbols[$k]' <<<"$STORED")
  SYM_SAFE=$(jq -r --arg k "$TSAFE" '.asset_symbols[$k]' <<<"$STORED")
  OFFSET=$(jq -r .decimals_offset <<<"$STORED")
  RESTART_DELAY=$(jq -r .restart_delay <<<"$STORED")
  STALENESS=$(jq -r .staleness <<<"$STORED")
  CAP=$(jq -r .max_slippage_bps <<<"$STORED")
  MAX_TRADE=$(jq -r .max_trade_size <<<"$STORED")
}

# start_epoch after a recorded stop. Each wait has a bound.
restart_after_delay() { # stopped_at
  local wait_s restarted=no
  wait_s=$(($1 + RESTART_DELAY - $(date -u +%s) + 10))
  if [ "$wait_s" -gt 0 ] && [ "$wait_s" -le $((RESTART_DELAY + 60)) ]; then
    note "wait $wait_s s for restart_delay"
    sleep "$wait_s"
  fi
  for _ in 1 2 3 4 5 6; do
    if send "$VAULT" "$PROOF_ID" start_epoch; then
      restarted=yes
      break
    fi
    [ "$SEND_RESULT" = 48 ] || break
    sleep 10
  done
  echo "$restarted"
}

# --------------------------------------------------------------------------
# Part 2: deploy the test vault
# --------------------------------------------------------------------------

deploy_test_vault() {
  echo
  echo "== Part 2: deploy the test vault"
  local asset sha wasm_dir filled drc
  [ "$PV_ASSET" = "$XLM" ] || die "the base asset of the product vault is not the XLM asset contract $XLM"
  # The proof account issues the test safe asset, so it needs no trustline.
  asset="$SAFE_CODE:$PROOF"
  TSAFE=$(cli contract id asset --asset "$asset" 2>/dev/null) || die "cannot derive the id of $asset"
  sim "$TSAFE" "$PROOF_ID" decimals
  if [ "$SIM_RESULT" != ok ]; then
    classic "deploy the asset contract of $asset" contract asset deploy --asset "$asset" --source-account "$PROOF_ID" ||
      die "the deploy of the asset contract of $asset failed"
  fi
  add_id test_safe_asset "$TSAFE"
  add_id test_safe_classic_asset "$asset"

  # The vault code: the code of the product vault, fetched onchain, or VAULT_WASM.
  wasm_dir=$OUT_DIR/wasm
  mkdir -p "$wasm_dir"
  if [ -n "${VAULT_WASM:-}" ]; then
    cp "$VAULT_WASM" "$wasm_dir/strategy_vault.wasm"
  else
    cli contract fetch --id "$PV" --out-file "$wasm_dir/strategy_vault.wasm" >/dev/null 2>&1 || die "cannot fetch the code of $PV"
  fi
  sha=$(shasum -a 256 "$wasm_dir/strategy_vault.wasm" | cut -d' ' -f1)
  [ "$sha" = "$PV_HASH" ] || die "the vault wasm to deploy has sha256 $sha, the product vault runs $PV_HASH"
  cp "${TEST_WASM_DIR:-$ROOT/$(pp .wasm_dir)}/test_router.wasm" "${TEST_WASM_DIR:-$ROOT/$(pp .wasm_dir)}/test_oracle.wasm" "$wasm_dir/" ||
    die "no local build of test_router.wasm and test_oracle.wasm"

  filled=$OUT_DIR/vault-params.filled.json
  jq --arg p "$PROOF" --arg b "$XLM" --arg s "$TSAFE" --arg rpc "$RPC_URL" '
    def f: if . == "PROOF_ACCOUNT" then $p elif . == "BASE_ASSET" then $b elif . == "TEST_SAFE" then $s else . end;
    walk(if type == "object" then with_entries(.key |= f) elif type == "string" then f else . end)
    | .rpc_url = $rpc' "$PARAMS_FILE" >"$filled"

  note "deploy: deployment/vault-deploy.sh (log $OUT_DIR/deploy.log)"
  drc=0
  (cd "$ROOT" && DEPLOYER="$PROOF_ID" RPC_URL="$RPC_URL" WASM_DIR="$wasm_dir" STELLAR_BIN="$STELLAR" \
    RECORD_FILE="$OUT_DIR/deploy-record.json" deployment/vault-deploy.sh "$filled") >"$OUT_DIR/deploy.log" 2>&1 || drc=$?
  VAULT=$(grep -o 'deployed strategy_vault.wasm: C[A-Z2-7]\{55\}' "$OUT_DIR/deploy.log" | tail -1 | awk '{print $3}') || true
  ROUTER=$(grep -o 'deployed test_router.wasm: C[A-Z2-7]\{55\}' "$OUT_DIR/deploy.log" | tail -1 | awk '{print $3}') || true
  ORACLE=$(grep -o 'deployed test_oracle.wasm: C[A-Z2-7]\{55\}' "$OUT_DIR/deploy.log" | tail -1 | awk '{print $3}') || true
  if [ -n "$VAULT" ]; then DEPLOYED=yes; fi
  add_id test_vault "${VAULT:-}"
  add_id test_router "${ROUTER:-}"
  add_id test_oracle "${ORACLE:-}"
  save_state
  WHY="vault-deploy.sh deployed the test contracts, compared their onchain code with the files, read each getter and constructor event, sent the seed deposit and start_epoch."
  record "part 2: deploy script ends with RESULT: PASS" "exit 0" "exit $drc"
  [ "$drc" = 0 ] && [ -n "$VAULT" ] && [ -n "$ROUTER" ] && [ -n "$ORACLE" ] || die "the deploy of the test vault failed (log $OUT_DIR/deploy.log)"

  TV_HASH=$(code_hash "$VAULT")
  add_hash test_vault "$TV_HASH"
  add_hash test_router "$(code_hash "$ROUTER")"
  add_hash test_oracle "$(code_hash "$ORACLE")"
  WHY="Both hashes are the sha256 of the code that each contract runs, fetched onchain now. Equal hashes mean that the scenarios of part 2 run the code of the product vault."
  record "part 2: test vault runs the wasm of the product vault" "$PV_HASH" "$TV_HASH"
  OTHER_TOKEN=$TSAFE
  OTHER_ROUTER=$ROUTER
}

save_state() {
  jq -n --arg net "$NETWORK" --arg pv "$PV" --arg p "$PROOF" --arg r "${RETURN_TO:-}" --arg v "${VAULT:-}" \
    --arg ro "${ROUTER:-}" --arg o "${ORACLE:-}" --arg s "${TSAFE:-}" \
    '{network: $net, product_vault: $pv, proof_account: $p, return_to: $r, test_vault: $v,
      test_router: $ro, test_oracle: $o, test_safe_asset: $s}' >"$STATE_FILE"
}

# --------------------------------------------------------------------------
# Part 2: staged scenarios
# --------------------------------------------------------------------------

part2() {
  local nav_before safe_before n e0 e1 f a y x p p2 need r stopped_at s sup want_xlm want_safe out restarted
  load_test_vault
  echo
  echo "== Part 2: staged scenarios on the test vault $VAULT"
  quotes_at_one
  market 10000 0
  mint_safe "$ROUTER" "$ROUTER_SAFE"
  WHY="vault-deploy.sh sent start_epoch after the seed deposit."
  expect_eq "part 2: start: the epoch is live" true "$(epoch | jq -r .active)"

  # Slippage bounds.
  market 10000 5000
  WHY="The test router pays 50 % under the price. min_amount_out is 99 % of the fair output. 24 comes only from the check of the measured output against min_amount_out."
  trade_sim "part 2: slippage: output under min_amount_out" 24 "$XLM" "$TSAFE" "$TRADE" "$(calc "$TRADE * 99 / 100")"
  market 10000 $((CAP + 1))
  WHY="min_amount_out is 1, under any bound. The fill is 1 bps worse than the oracle cap max_slippage_bps allows. 43 comes only from the check of the measured output against the oracle value less the cap."
  trade_sim "part 2: slippage: fill 1 bps over the cap, min_amount_out 1" 43 "$XLM" "$TSAFE" "$TRADE" 1
  market 10000 "$CAP"
  WHY="The same trade with a fill exactly at the cap passes the simulation: the bound is max_slippage_bps, not a lower value."
  trade_sim "part 2: slippage: fill exactly at the cap (simulation)" ok "$XLM" "$TSAFE" "$TRADE" 1
  market 10000 0
  nav_before=$(value "$VAULT" total_assets)
  safe_before=$(bal "$TSAFE" "$VAULT")
  n=$(nonce)
  WHY="A fair fill is sent and the network reports SUCCESS."
  trade_sent "part 2: slippage: fair trade is accepted" "$XLM" "$TSAFE" "$TRADE" "$(calc "$TRADE * 99 / 100")"
  expect_eq "part 2: slippage: fair trade moves the nonce" $((n + 1)) "$(nonce)"
  expect_eq "part 2: slippage: fair trade keeps the NAV" "$nav_before" "$(value "$VAULT" total_assets)"
  expect_eq "part 2: slippage: fair trade pays TSAFE at the price" "$TRADE" "$(calc "$(bal "$TSAFE" "$VAULT") - $safe_before")"

  # Price deviation.
  e0=$(epoch)
  quote "$SYM_XLM" "$DEV_UP" 0 "$ONE"
  market "$(bps_for "$DEV_UP")" 0
  WHY="The XLM quote is 10 % over its history, over deviation_bps. 41 is the deviation error."
  trade_sim "part 2: deviation: trade that adds risk" 41 "$TSAFE" "$XLM" "$TRADE" 1
  WHY="The XLM quote deviates: a deposit uses the strict price rule."
  expect_code "part 2: deviation: deposit" 41 "$VAULT" "$PROOF_ID" deposit --from "$PROOF" --assets "$TRADE" --receiver "$PROOF"
  WHY="The XLM quote deviates: a withdraw at that price waits."
  expect_code "part 2: deviation: withdraw" 41 "$VAULT" "$PROOF_ID" withdraw --owner "$PROOF" --assets 1000000 --receiver "$PROOF"
  WHY="A trade into the safe asset passes a deviating price, so the vault can still sell in a fast fall."
  trade_sent "part 2: deviation: trade into the safe asset passes" "$XLM" "$TSAFE" "$SMALL" 1
  expect_eq "part 2: deviation: the epoch does not move" "$e0" "$(epoch)"
  quote "$SYM_XLM" "$ONE" 0 "$ONE"
  quote "$SYM_SAFE" "$DEV_UP" 0 "$ONE"
  market "$(calc "10000 * $DEV_UP / $ONE")" 0
  WHY="The safe asset quote is 10 % over its history. Each leg of a price is checked."
  expect_code "part 2: deviation on the safe leg: deposit" 41 "$VAULT" "$PROOF_ID" deposit --from "$PROOF" --assets "$TRADE" --receiver "$PROOF"
  WHY="The safe asset quote deviates: a trade that adds risk is refused."
  trade_sim "part 2: deviation on the safe leg: trade that adds risk" 41 "$TSAFE" "$XLM" "$TRADE" 1
  quote "$SYM_SAFE" "$ONE" 0 "$ONE"
  market 10000 0

  # Stale price.
  quote "$SYM_XLM" "$ONE" $((STALENESS + 100)) "$ONE"
  WHY="The XLM quote is staleness + 100 s old. 40 is the stale error, for each caller and each use."
  expect_code "part 2: stale price: deposit" 40 "$VAULT" "$PROOF_ID" deposit --from "$PROOF" --assets "$TRADE" --receiver "$PROOF"
  WHY="A stale quote stops a withdraw too."
  expect_code "part 2: stale price: withdraw" 40 "$VAULT" "$PROOF_ID" withdraw --owner "$PROOF" --assets 1000000 --receiver "$PROOF"
  WHY="A stale quote stops a trade into the safe asset too."
  trade_sim "part 2: stale price: trade into the safe asset" 40 "$XLM" "$TSAFE" "$SMALL" 1
  quote "$SYM_XLM" "$ONE" 0 "$ONE"
  expect_eq "part 2: price cases leave the epoch as it was" "$e0" "$(epoch)"

  # Floor check on a trade.
  WHY="The share value is over the floor: record_stop records no stop."
  expect_code "part 2: floor: record_stop over the floor" 47 "$VAULT" "$PROOF_ID" record_stop
  floor_units() { calc "$(epoch | jq -r .floor) * $(supply) / $ONE"; }
  f=$(floor_units)
  a=$(calc "2 * $f * $FLOOR_MARGIN_BPS / $BAD_FILL_BPS + 1")
  [ "$(calc "$a <= $MAX_TRADE")" = 1 ] || die "the floor case needs a trade of $a, over max_trade_size"
  # TSAFE for the trade: the proof account issues it into the vault.
  y=$(bal "$TSAFE" "$VAULT")
  if [ "$(calc "$y < $a + $a / 5")" = 1 ]; then mint_safe "$VAULT" "$(calc "$a + $a / 5 - $y")"; fi
  x=$(bal "$XLM" "$VAULT")
  y=$(bal "$TSAFE" "$VAULT")
  f=$(floor_units)
  # The XLM price that puts the share value FLOOR_MARGIN_BPS over the floor.
  p=$(calc "($f * (10000 + $FLOOR_MARGIN_BPS) / 10000 - $y) * $ONE / $x")
  [ "$(calc "$p > 0")" = 1 ] || die "no XLM price puts the value just over the floor (XLM $x, TSAFE $y, floor $f)"
  quote "$SYM_XLM" "$p" 0 "$p"
  market "$(bps_for "$p")" 0
  expect_eq "part 2: floor: staged value just over the floor" true \
    "$(yes_no "$(value "$VAULT" share_value_safe) > $(epoch | jq -r .floor)")"
  expect_eq "part 2: floor: not stopped" false "$(value "$VAULT" strategy_stopped)"
  # The test router pays the XLM of the trade: it must hold it for the simulation.
  need=$(calc "$a * $(bps_for "$p") / 10000 + 1")
  r=$(bal "$XLM" "$ROUTER")
  if [ "$(calc "$r < $need")" = 1 ]; then
    must "$XLM" "$PROOF_ID" transfer --from "$PROOF" --to "$ROUTER" --amount "$(calc "$need - $r")"
  fi
  set_cfg ".max_slippage_bps = $WIDE_SLIPPAGE_CAP"
  market "$(bps_for "$p")" "$BAD_FILL_BPS"
  WHY="The value is $FLOOR_MARGIN_BPS bps over the floor. A trade that adds risk with a fill $BAD_FILL_BPS bps under the price would put it under the floor. The cap is at its limit, so the oracle cap lets the fill pass, and 28 comes only from the floor check after the swap."
  trade_sim "part 2: floor: trade that adds risk and breaks the floor" 28 "$TSAFE" "$XLM" "$a" 1
  market "$(bps_for "$p")" 0
  set_cfg .
  WHY="The same trade at a fair fill, with the stored config, passes the simulation: the refusal above comes from the fill under the floor."
  trade_sim "part 2: floor: the same trade at a fair fill (simulation)" ok "$TSAFE" "$XLM" "$a" 1

  # Stop and latch at the floor.
  p2=$(calc "$p * 85 / 100")
  quote "$SYM_XLM" "$p2" 0 "$p2"
  market "$(bps_for "$p2")" 0
  WHY="XLM falls 15 % more: the share value is under the floor."
  expect_eq "part 2: stop: strategy_stopped after the fall" true "$(value "$VAULT" strategy_stopped)"
  expect_eq "part 2: stop: no stop is recorded yet" 0 "$(epoch | jq -r .stopped_at)"
  WHY="Anyone can record the stop on checked prices."
  expect_sent "part 2: stop: record_stop latches the stop" "$VAULT" "$PROOF_ID" record_stop
  stopped_at=$(epoch | jq -r .stopped_at)
  expect_eq "part 2: stop: the stop time is recorded" true "$(yes_no "$stopped_at > 0")"
  WHY="start_epoch after a stop waits for restart_delay ($RESTART_DELAY s)."
  expect_code "part 2: restart: start_epoch before restart_delay" 48 "$VAULT" "$PROOF_ID" start_epoch
  WHY="After the stop no trade may add risk. 44 is the stop error."
  trade_sim "part 2: latch: trade that adds risk" 44 "$TSAFE" "$XLM" "$SMALL" 1
  WHY="After the stop the deposits are closed."
  expect_code "part 2: latch: deposit" 44 "$VAULT" "$PROOF_ID" deposit --from "$PROOF" --assets "$TRADE" --receiver "$PROOF"
  e1=$(epoch)
  WHY="After the stop a trade into the safe asset stays open."
  trade_sent "part 2: latch: trade into the safe asset passes" "$XLM" "$TSAFE" "$SMALL" 1
  expect_eq "part 2: latch: the trade writes no epoch value" "$e1" "$(epoch)"

  # Two-asset exit after the stop: pro rata in XLM and TSAFE.
  s=$(calc "$(bal "$VAULT" "$PROOF") / 10")
  sup=$(calc "$(supply) + 10^$OFFSET")
  want_xlm=$(calc "$(bal "$XLM" "$VAULT") * $s / $sup")
  want_safe=$(calc "$(bal "$TSAFE" "$VAULT") * $s / $sup")
  WHY="After the stop redeem_in_kind pays the part of each token that the shares own."
  expect_sent "part 2: two-asset exit: redeem_in_kind after the stop" "$VAULT" "$PROOF_ID" redeem_in_kind --owner "$PROOF" --shares "$s" --receiver "$PROOF"
  out=$SEND_JSON
  expect_eq "part 2: two-asset exit: XLM part pro rata" "$want_xlm" "$(paid "$out" "$XLM")"
  expect_eq "part 2: two-asset exit: TSAFE part pro rata" "$want_safe" "$(paid "$out" "$TSAFE")"
  expect_eq "part 2: two-asset exit: both assets are paid" true "$(yes_no "$(paid "$out" "$XLM") > 0 && $(paid "$out" "$TSAFE") > 0")"

  # The price recovers: the latch stays.
  quote "$SYM_XLM" "$ONE" 0 "$ONE"
  market 10000 0
  WHY="The price is back at the start, over the floor. The recorded stop stays."
  expect_eq "part 2: latch: the stop stays after the price recovers" true "$(value "$VAULT" strategy_stopped)"
  expect_eq "part 2: latch: the stop time does not move" "$stopped_at" "$(epoch | jq -r .stopped_at)"
  WHY="The recorded stop still refuses a trade that adds risk."
  trade_sim "part 2: latch: trade that adds risk after the recovery" 44 "$TSAFE" "$XLM" "$SMALL" 1

  # Restart delay.
  restarted=$(restart_after_delay "$stopped_at")
  WHY="start_epoch after restart_delay is sent and the network reports SUCCESS."
  expect_eq "part 2: restart: start_epoch after restart_delay" yes "$restarted"
  expect_eq "part 2: restart: the stop is cleared" 0 "$(epoch | jq -r .stopped_at)"
  WHY="A live epoch cannot restart."
  expect_code "part 2: restart: start_epoch while live" 46 "$VAULT" "$PROOF_ID" start_epoch
}

# --------------------------------------------------------------------------
# Final exit: the XLM goes back to the proof account, then to RETURN_TO
# --------------------------------------------------------------------------

final_exit() {
  local ep sup restarted r d y s xb merged
  echo
  echo "== Final exit of the test vault $VAULT"
  load_test_vault
  quotes_at_one
  market 10000 0
  if [ "$(value "$VAULT" paused)" = true ]; then must "$VAULT" "$PROOF_ID" unpause --caller "$PROOF"; fi
  [ "$(json_value "$VAULT" get_config | jq -S -c .)" = "$(jq -S -c . <<<"$BASE_CFG")" ] || set_cfg .
  ep=$(epoch)
  sup=$(supply)
  if [ "$(jq -r .stopped_at <<<"$ep")" != 0 ]; then
    restarted=$(restart_after_delay "$(jq -r .stopped_at <<<"$ep")")
    [ "$restarted" = yes ] || die "start_epoch after the stop failed"
  elif [ "$(jq -r .active <<<"$ep")" != true ] && [ "$(calc "$sup > 0")" = 1 ]; then
    must "$VAULT" "$PROOF_ID" start_epoch
  fi
  # The XLM of the test router comes back to the vault: TSAFE for XLM at 1.0.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    r=$(bal "$XLM" "$ROUTER")
    [ "$(calc "$r > 0")" = 1 ] || break
    d=$r
    if [ "$(calc "$d > $MAX_TRADE")" = 1 ]; then d=$MAX_TRADE; fi
    y=$(bal "$TSAFE" "$VAULT")
    if [ "$(calc "$y < $d")" = 1 ]; then mint_safe "$VAULT" "$(calc "$d - $y")"; fi
    trade_must "$TSAFE" "$XLM" "$d" "$d"
  done
  WHY="The test router pays XLM to any caller of swap, so it must hold none at the end."
  expect_eq "final exit: the test router holds no XLM" 0 "$(bal "$XLM" "$ROUTER")"
  # TSAFE over the share of the virtual offset, so that each unit of XLM is paid.
  y=$(bal "$TSAFE" "$VAULT")
  if [ "$(calc "$y < 10000000")" = 1 ]; then mint_safe "$VAULT" "$(calc "10000000 - $y")"; fi
  s=$(bal "$VAULT" "$PROOF")
  if [ "$(calc "$s > 0")" = 1 ]; then
    xb=$(bal "$XLM" "$VAULT")
    WHY="A full exit with each share of the proof account. Before a stop the vault pays XLM first."
    expect_sent "final exit: redeem_in_kind of each share" "$VAULT" "$PROOF_ID" redeem_in_kind --owner "$PROOF" --shares "$s" --receiver "$PROOF"
    expect_eq "final exit: each unit of XLM of the vault is paid" "$xb" "$(paid "$SEND_JSON" "$XLM")"
  fi
  expect_eq "final exit: the vault holds no XLM" 0 "$(bal "$XLM" "$VAULT")"
  expect_eq "final exit: the proof account holds no share" 0 "$(bal "$VAULT" "$PROOF")"
  # Account merge: the XLM of the proof account goes to RETURN_TO.
  BAL_BEFORE_MERGE=$(account_balance "$PROOF")
  if classic "account merge into $RETURN_TO" tx new account-merge --source-account "$PROOF_ID" --account "$RETURN_TO"; then
    merged=$(rpc getTransaction "{\"hash\":\"$CLASSIC_TX\",\"xdrFormat\":\"json\"}" |
      jq -r '[.. | objects | select(has("account_merge")) | .account_merge.success? // empty] | .[0] // empty')
    record "final exit: account merge into RETURN_TO" ok ok "$CLASSIC_TX"
    MERGED=${merged:-}
  else
    record "final exit: account merge into RETURN_TO" ok "failed" "${CLASSIC_TX:-}"
    MERGED=""
  fi
  expect_eq "final exit: the proof account is closed" none "$(account_balance "$PROOF")"
}

# --------------------------------------------------------------------------
# Run
# --------------------------------------------------------------------------

DEPLOYED=no
IN_EXIT=no
FINISHED=no
MERGED=""
BAL_BEFORE_MERGE=""
on_exit() {
  local rc=$? reason exit_rc
  [ "$FINISHED" = yes ] && return
  trap - EXIT
  set +e
  reason=$(head -1 "$ABORT_FILE" 2>/dev/null)
  [ -n "$reason" ] || reason="exit code $rc"
  if [ "$DEPLOYED" = yes ] && [ "$IN_EXIT" = no ]; then
    note "the test vault holds funds: the script runs the final exit now"
    (
      set -e
      IN_EXIT=yes
      final_exit
    )
    exit_rc=$?
    [ "$exit_rc" = 0 ] || note "the final exit failed: run again with --recover $STATE_FILE"
  fi
  write_proof_report "$reason"
  exit 1
}
trap on_exit EXIT

if [ -n "$RECOVER" ]; then
  jq -e --arg n "$NETWORK" '.network == $n' "$RECOVER" >/dev/null || die "the state file is not for $NETWORK"
  PV=$(jq -r .product_vault "$RECOVER")
  VAULT=$(jq -r .test_vault "$RECOVER")
  ROUTER=$(jq -r .test_router "$RECOVER")
  ORACLE=$(jq -r .test_oracle "$RECOVER")
  TSAFE=$(jq -r .test_safe_asset "$RECOVER")
  RETURN_TO=${RETURN_TO:-$(jq -r .return_to "$RECOVER")}
  [ "$(jq -r .proof_account "$RECOVER")" = "$PROOF" ] || die "PROOF_ID is not the proof account of the state file"
  add_id test_vault "$VAULT"
  add_id test_router "$ROUTER"
  add_id test_oracle "$ORACLE"
  add_id test_safe_asset "$TSAFE"
  IN_EXIT=yes
  final_exit
  FINISHED=yes
  add_extra balances "$(jq -c -n --arg m "$MERGED" '{returned_by_merge_stroops: $m}')"
  write_proof_report
  exit $?
fi

read_product
if [ "$PART" = 1 ]; then
  need OTHER_TOKEN OTHER_ROUTER
  part1
  FINISHED=yes
  write_proof_report
  exit $?
fi

need RETURN_TO
case "$RETURN_TO" in G???????????????????????????????????????????????????????) ;; *) die "RETURN_TO is not an account address" ;; esac
[ "$RETURN_TO" != "$PROOF" ] || die "RETURN_TO is the proof account"
[ "$(account_balance "$RETURN_TO")" != none ] || die "RETURN_TO $RETURN_TO does not exist"
START_BALANCE=$(account_balance "$PROOF")
case "$START_BALANCE" in none | error | "") die "cannot read the account of the proof account $PROOF" ;; esac
[ "$(calc "$START_BALANCE >= $MIN_START")" = 1 ] ||
  die "the proof account holds $START_BALANCE stroops, the run needs $MIN_START"
add_id return_to "$RETURN_TO"
echo "Proof account: $PROOF  balance $START_BALANCE stroops  return to $RETURN_TO"

deploy_test_vault
part1
part2
IN_EXIT=yes
final_exit
FINISHED=yes
add_extra balances "$(jq -c -n --arg s "$START_BALANCE" --arg b "$BAL_BEFORE_MERGE" --arg m "$MERGED" '{
  proof_account_start_stroops: ($s | tonumber), proof_account_before_merge_stroops: ($b | tonumber? // $b),
  returned_by_merge_stroops: ($m | tonumber? // $m),
  net_cost_stroops: (if ($m | tonumber?) then (($s | tonumber) - ($m | tonumber)) else null end)}')"
add_extra test_config "$BASE_CFG"
write_proof_report
