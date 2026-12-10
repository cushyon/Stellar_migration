#!/usr/bin/env bash
# Shared helpers of the safeguard scripts. Source this file. Do not run it.
#
# Environment:
#   NETWORK             testnet or mainnet. The script stops when the RPC server
#                       answers with another network passphrase.
#   RPC_URL             RPC server.
#   STELLAR_BIN         stellar-cli to use (default: stellar). 28.1.0 or later.
#   STELLAR_CONFIG_DIR  config folder of the identities (optional).
#   REPORT              report file (JSON).
#
# Each case has one expected result:
#   expect_code   the simulation must fail with this exact contract error code.
#   expect_auth   the network must refuse the signature of this identity, and accept
#                 the signature of the control identity.
#   expect_sent   the transaction must be sent and its status must be SUCCESS.
#   expect_eq     two values must be equal.
# Any other result is a fail: a call that fails for another reason never passes.
# A setup step that fails stops the script (must).

export STELLAR_NO_CACHE=true
STELLAR=${STELLAR_BIN:-stellar}
PASS=0
FAIL=0
CASES_FILE=$(mktemp)
LAST_TX=""
FAR=9999999999

note() { printf '%s\n' "$*" >&2; }

need() { # names of variables that must be set
  local v
  for v in "$@"; do
    [ -n "${!v:-}" ] || {
      note "STOP: set $v"
      exit 2
    }
  done
}

passphrase_of() {
  case "$1" in
    testnet) echo "Test SDF Network ; September 2015" ;;
    mainnet | public) echo "Public Global Stellar Network ; September 2015" ;;
    *) return 1 ;;
  esac
}

# Stop unless the RPC server is on the network that NETWORK names. Run it before
# the first call.
net_init() {
  need NETWORK RPC_URL
  PASSPHRASE=$(passphrase_of "$NETWORK") || {
    note "STOP: unknown NETWORK \"$NETWORK\""
    exit 2
  }
  local got
  got=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 20 -X POST -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getNetwork"}' "$RPC_URL" | jq -r '.result.passphrase // empty')
  if [ "$got" != "$PASSPHRASE" ]; then
    note "STOP: the RPC server $RPC_URL has the passphrase \"$got\", not the one of $NETWORK"
    exit 2
  fi
  note "network: $NETWORK, RPC $RPC_URL, passphrase checked; stellar-cli: $("$STELLAR" --version | head -1)"
}

# stellar-cli with the network options before "--".
cli() {
  local pre=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do
    pre+=("$1")
    shift
  done
  if [ -n "${STELLAR_CONFIG_DIR:-}" ]; then
    pre+=(--config-dir "$STELLAR_CONFIG_DIR")
  fi
  "$STELLAR" "${pre[@]}" --rpc-url "$RPC_URL" --network-passphrase "$PASSPHRASE" "$@"
}

addr() { # identity name, or an account address that is used as it is
  case "$1" in G???????????????????????????????????????????????????????) echo "$1"; return ;; esac
  if [ -n "${STELLAR_CONFIG_DIR:-}" ]; then
    "$STELLAR" keys address "$1" --config-dir "$STELLAR_CONFIG_DIR"
  else
    "$STELLAR" keys address "$1"
  fi
}

# The result of a failed call, from the CLI text: the contract error code, or
# "auth: ..." for an authorization error, or "host: ..." for another host error.
outcome_of() { # text
  local err
  err=$(printf '%s' "$1" | grep -o 'HostError: Error([A-Za-z]*, [^)]*)' | head -1 | sed 's/HostError: //')
  case "$err" in
    "Error(Contract, #"*) printf '%s' "$err" | grep -o '[0-9]\+' ;;
    "Error(Auth, "*) echo "auth: $err" ;;
    "") echo "other: $(printf '%s' "$1" | grep -i 'error' | head -1 | cut -c1-120)" ;;
    *) echo "host: $err" ;;
  esac
}

# True when a CLI failure text is a network fault and no contract result.
transport_fault() { # text
  printf '%s' "$1" | grep -q 'HostError' && return 1
  printf '%s' "$1" | grep -qiE 'timeout|timed out|error sending request|connection|status code 5[0-9][0-9]|status code 429|too many requests|transport'
}

# A call as an unsigned transaction, with no simulation. The build reads the
# account and the contract interface only, so a failure gets up to two more
# tries, 5 s apart.
build_call() { # id, source address, function, args...
  local id=$1 a=$2 xdr err try
  shift 2
  err=$(mktemp)
  for try in 1 2 3; do
    if xdr=$(cli contract invoke --id "$id" --source "$a" --build-only -- "$@" 2>"$err"); then
      rm -f "$err"
      printf '%s' "$xdr"
      return 0
    fi
    [ "$try" -lt 3 ] && sleep 5
  done
  note "build of $1 on $id failed: $(tail -1 "$err" | cut -c1-200)"
  rm -f "$err"
  return 1
}

# The stellar-cli simulation of a built transaction. Prints the transaction with
# its resources, or the error text. A network fault gets up to two more tries,
# 5 s apart.
simulate_built() { # source address, transaction
  local out err rc try
  err=$(mktemp)
  for try in 1 2 3; do
    out=$(cli tx simulate --source-account "$1" "$2" 2>"$err") && rc=0 || rc=$?
    [ "$rc" -ne 0 ] && transport_fault "$(cat "$err")" && [ "$try" -lt 3 ] && { sleep 5; continue; }
    break
  done
  if [ "$rc" -eq 0 ]; then printf '%s' "$out"; else cat "$err"; fi
  rm -f "$err"
  return "$rc"
}

# Simulation. Sets SIM_OUT (the value) and SIM_RESULT ("ok" or the outcome).
# A network fault gets up to two more tries, 5 s apart.
sim() { # id, source identity, function, args...
  local id=$1 src=$2 out rc try
  shift 2
  for try in 1 2 3; do
    out=$(cli contract invoke --id "$id" --source "$src" --send=no -- "$@" 2>&1) && rc=0 || rc=$?
    [ "$rc" -ne 0 ] && transport_fault "$out" && [ "$try" -lt 3 ] && { sleep 5; continue; }
    break
  done
  if [ "$rc" -eq 0 ]; then
    SIM_RESULT=ok
    SIM_OUT=$(printf '%s\n' "$out" | tail -1)
  else
    SIM_RESULT=$(outcome_of "$out")
    SIM_OUT=""
  fi
}

# Read a value. Stops the script when the read fails.
value() { # id, function, args...
  local id=$1
  shift
  sim "$id" "$READER" "$@"
  [ "$SIM_RESULT" = ok ] || die "read $1 on $id failed: $SIM_RESULT"
  printf '%s' "$SIM_OUT" | tr -d '"'
}
json_value() { # id, function, args...: the raw JSON value
  local id=$1
  shift
  sim "$id" "$READER" "$@"
  [ "$SIM_RESULT" = ok ] || die "read $1 on $id failed: $SIM_RESULT"
  printf '%s' "$SIM_OUT"
}

tx_status() { # hash. Asks up to 6 times, 5 s apart, while the answer is not final.
  local status=UNKNOWN i
  for i in 1 2 3 4 5 6; do
    status=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 20 -X POST -H 'Content-Type: application/json' \
      -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getTransaction\",\"params\":{\"hash\":\"$1\"}}" "$RPC_URL" 2>/dev/null |
      jq -r '.result.status // "UNKNOWN"' 2>/dev/null) || status=UNKNOWN
    case "$status" in SUCCESS | FAILED) break ;; esac
    [ "$i" -lt 6 ] && sleep 5
  done
  echo "$status"
}

# Signed transaction. Returns 0 only when the network reports SUCCESS. Sets
# LAST_TX, SEND_OUT (the return value) and SEND_RESULT. With TX_LOG set, each
# signed transaction gets one JSON line in that file.
send() {
  local rc=0
  send_once "$@" || rc=$?
  if [ -n "${TX_LOG:-}" ] && [ -n "$LAST_TX" ]; then
    jq -c -n --arg t "$LAST_TX" --arg c "$1" --arg f "$3" --arg r "$SEND_RESULT" \
      '{transaction: $t, contract: $c, function: $f, result: $r}' >>"$TX_LOG"
  fi
  return "$rc"
}
send_once() { # id, source identity, function, args...
  local id=$1 src=$2 out rc status try
  shift 2
  SEND_JSON=""
  SEND_OUT=""
  # A network fault before the signature sent nothing, so a new try is safe.
  for try in 1 2 3; do
    LAST_TX=""
    out=$(cli contract invoke --id "$id" --source "$src" --send=yes -- "$@" 2>&1) && rc=0 || rc=$?
    LAST_TX=$(printf '%s' "$out" | grep -o 'Signing transaction: [0-9a-f]\{64\}' | tail -1 | cut -d' ' -f3)
    [ "$rc" -ne 0 ] && [ -z "$LAST_TX" ] && transport_fault "$out" && [ "$try" -lt 3 ] && { sleep 5; continue; }
    break
  done
  if [ "$rc" -ne 0 ]; then
    # A network fault after the signature: the network status decides.
    if [ -n "$LAST_TX" ] && transport_fault "$out" && [ "$(tx_status "$LAST_TX")" = SUCCESS ]; then
      SEND_RESULT=ok
      SEND_JSON=$(cli tx fetch result --hash "$LAST_TX" --output json 2>/dev/null |
        jq -c '.result.results[0].tx.invoke_host_function.success // empty' 2>/dev/null || true)
      return 0
    fi
    SEND_RESULT=$(outcome_of "$out")
    return 1
  fi
  status=$(tx_status "$LAST_TX")
  if [ "$status" != SUCCESS ]; then
    SEND_RESULT="status $status"
    return 1
  fi
  SEND_RESULT=ok
  SEND_JSON=$(printf '%s\n' "$out" | tail -1)
  SEND_OUT=$(printf '%s' "$SEND_JSON" | tr -d '"')
  return 0
}

# A setup step. Stops the script when it fails.
must() { # id, source identity, function, args...
  send "$@" || die "setup step $3 on $1 failed: $SEND_RESULT ${LAST_TX:+(transaction $LAST_TX)}"
}

# Simulation with authorization in enforce mode: the signature of the source
# account is the only one. Sets AUTH_RESULT ("ok" or the outcome).
auth_sim() { # id, source identity, function, args...
  local id=$1 src=$2 a xdr simx resp err
  shift 2
  a=$(addr "$src")
  xdr=$(build_call "$id" "$a" "$@") || die "cannot build $1 on $id"
  if ! simx=$(simulate_built "$a" "$xdr"); then
    AUTH_RESULT=$(outcome_of "$simx")
    return
  fi
  resp=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 30 -X POST -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"simulateTransaction\",\"params\":{\"transaction\":\"$simx\",\"authMode\":\"enforce\"}}" "$RPC_URL")
  err=$(jq -r '.result.error // .error.message // empty' <<<"$resp")
  if [ -z "$err" ]; then AUTH_RESULT=ok; else AUTH_RESULT=$(outcome_of "$err"); fi
}

# Resources of one call, from a simulation of the network. Prints one JSON object:
# instructions, disk read bytes, write bytes, footprint entries, the minimum
# resource fee (stroops) and the transaction size (bytes).
measure() { # id, source identity, function, args...
  local id=$1 src=$2 a xdr resp data size
  shift 2
  a=$(addr "$src")
  xdr=$(build_call "$id" "$a" "$@") || die "cannot build $1 on $id"
  resp=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 30 -X POST -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"simulateTransaction\",\"params\":{\"transaction\":\"$xdr\"}}" "$RPC_URL")
  [ -z "$(jq -r '.result.error // empty' <<<"$resp")" ] || die "simulation of $1 failed: $(jq -r .result.error <<<"$resp" | head -1)"
  data=$(jq -r .result.transactionData <<<"$resp" | "$STELLAR" xdr decode --type SorobanTransactionData --output json)
  size=$(cli tx simulate --source-account "$a" "$xdr" 2>/dev/null | tr -d '\n' | base64 -d 2>/dev/null | wc -c | tr -d ' ')
  jq -c -n --argjson d "$data" --arg fee "$(jq -r .result.minResourceFee <<<"$resp")" --arg size "$size" \
    --arg ledger "$(jq -r .result.latestLedger <<<"$resp")" '{
      instructions: ($d.resources.instructions | tonumber),
      disk_read_bytes: ($d.resources.disk_read_bytes // $d.resources.read_bytes | tonumber),
      write_bytes: ($d.resources.write_bytes | tonumber),
      read_only_entries: ($d.resources.footprint.read_only | length),
      read_write_entries: ($d.resources.footprint.read_write | length),
      min_resource_fee_stroops: ($fee | tonumber),
      tx_size_bytes_unsigned: ($size | tonumber),
      simulated_at_ledger: ($ledger | tonumber)}'
}

# Per-transaction limits of the network, read from its config entries now.
network_limits() {
  local keys="" id k resp out='{}' x
  for id in contract_compute_v0 contract_ledger_cost_v0 contract_events_v0 contract_bandwidth_v0; do
    k=$(echo "{\"config_setting\":{\"config_setting_id\":\"$id\"}}" | "$STELLAR" xdr encode --type LedgerKey)
    keys="$keys\"$k\","
  done
  resp=$(curl -sS --connect-timeout 8 --retry 3 --retry-delay 2 -m 30 -X POST -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"getLedgerEntries\",\"params\":{\"keys\":[${keys%,}]}}" "$RPC_URL")
  for x in $(jq -r '.result.entries[].xdr' <<<"$resp"); do
    out=$(jq -c --argjson e "$("$STELLAR" xdr decode --type LedgerEntryData --output json <<<"$x")" '. + ($e.config_setting | to_entries[0].value)' <<<"$out")
  done
  jq -c --arg l "$(jq -r .result.latestLedger <<<"$resp")" '{
    read_at_ledger: ($l | tonumber),
    tx_max_instructions: (.tx_max_instructions | tonumber),
    tx_memory_limit: .tx_memory_limit,
    tx_max_disk_read_bytes: .tx_max_disk_read_bytes,
    tx_max_disk_read_entries: .tx_max_disk_read_entries,
    tx_max_write_bytes: .tx_max_write_bytes,
    tx_max_write_ledger_entries: .tx_max_write_ledger_entries,
    tx_max_contract_events_size_bytes: .tx_max_contract_events_size_bytes,
    tx_max_size_bytes: .tx_max_size_bytes}' <<<"$out"
}

# Events of the vault in one transaction: one line [topics, data] for each.
tx_events() { # hash, contract id
  cli tx fetch events --hash "$1" --output json 2>/dev/null |
    jq -c --arg v "$2" '[.contract_events | .. | objects | select(has("contract_id") and .contract_id == $v and has("body"))
      | .body.v0 | [[.topics[] | (.symbol // .address // .)], .data]]'
}

# --------------------------------------------------------------------------
# Cases and report
# --------------------------------------------------------------------------

# WHY (optional): the reason why the result proves the rule. It goes in the report
# with the next case only.
record() { # name, expected, got, [transaction]
  local status
  # An empty value is a read that failed. It never passes.
  if [ -n "$3" ] && [ "$2" = "$3" ]; then
    status=pass
    PASS=$((PASS + 1))
  else
    status=fail
    FAIL=$((FAIL + 1))
  fi
  printf '%-4s %-52s expect %-14s got %s%s\n' "$status" "$1" "$2" "$3" "${4:+  tx $4}"
  jq -c -n --arg c "$1" --arg e "$2" --arg g "$3" --arg s "$status" --arg t "${4:-}" --arg w "${WHY:-}" \
    '{case: $c, expected: $e, got: $g, status: $s} + (if $t == "" then {} else {transaction: $t} end)
     + (if $w == "" then {} else {why: $w} end)' >>"$CASES_FILE"
  WHY=""
}

expect_code() { # name, code, id, source, function, args...
  local name=$1 code=$2
  shift 2
  sim "$@"
  record "$name" "$code" "$SIM_RESULT"
}

expect_sent() { # name, id, source, function, args...
  local name=$1
  shift
  if send "$@"; then record "$name" ok ok "$LAST_TX"; else record "$name" ok "$SEND_RESULT" "$LAST_TX"; fi
}

# The signer is refused with an authorization error, and the same call passes with
# the control signer: so the refusal comes from the signature, not from the call.
expect_auth() { # name, id, signer, control signer, function, args...
  local name=$1 id=$2 signer=$3 control=$4 got control_result
  shift 4
  auth_sim "$id" "$control" "$@"
  control_result=$AUTH_RESULT
  auth_sim "$id" "$signer" "$@"
  got=$AUTH_RESULT
  case "$got" in "auth: "*) got=refused ;; esac
  [ "$control_result" = ok ] || got="control not accepted ($control_result)"
  record "$name" refused "$got"
}

expect_eq() { record "$@"; }

write_report() { # extra JSON object
  local extra='{}'
  [ $# -gt 0 ] && extra=$1
  mkdir -p "$(dirname "$REPORT")"
  jq -s --arg net "$NETWORK" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson pass "$PASS" \
    --argjson fail "$FAIL" --argjson extra "$extra" \
    '{network: $net, checked_at: $at} + $extra + {pass: $pass, fail: $fail, cases: .}' "$CASES_FILE" >"$REPORT"
  note "report: $REPORT"
}

ABORTED=""
die() {
  note "STOP: $*"
  ABORTED="$*"
  if [ -n "${REPORT:-}" ] && [ -n "${NETWORK:-}" ]; then
    write_report "$(jq -c -n --arg r "$*" '{aborted: $r}')"
  fi
  exit 1
}

finish() { # extra JSON object
  local extra='{}'
  [ $# -gt 0 ] && extra=$1
  echo
  echo "pass: $PASS  fail: $FAIL"
  write_report "$extra"
  rm -f "$CASES_FILE"
  [ "$FAIL" -eq 0 ]
}

# Arithmetic on i128 values (bash has 64 bits only).
calc() { echo "$*" | BC_LINE_LENGTH=0 bc; }
