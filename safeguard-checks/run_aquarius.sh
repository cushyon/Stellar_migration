#!/usr/bin/env bash
# One real trade in each direction through the Aquarius adapter, with the checks
# of the vault active (allowlists, trade size, cooldown, operator minimum, oracle
# cap, value floor).
#
# Trade 1 sells the base asset for the safe asset (it removes risk). Trade 2 buys
# the base asset back with half of the output (it adds risk). After each trade the
# script checks the nonce, the balance moves of the vault, the strategy event, the
# pool reserves, and that the adapter holds nothing. Before each trade it measures
# the resources of the call in a simulation, next to the limits of the network.
# The pool keeps the protocol part of its fee outside the reserves, so the input
# reserve and the protocol fee count grow by amount_in together.
#
# The pool price must be near the oracle price, or the vault refuses the trade
# with 43. The script stops first when the pool is too far from the feed. A
# testnet pool has no arbitrage traders: trade it back to the feed price first.
#
# Usage: safeguard-checks/run_aquarius.sh, with these variables:
#   NETWORK RPC_URL [STELLAR_BIN] [STELLAR_CONFIG_DIR] [REPORT]
#   VAULT ADAPTER OPERATOR_ID READER_ID
#   SELL_AMOUNT     base units for trade 1 (optional)
#   MIN_OUT_BPS     operator minimum, bps of the pool estimate (optional)
# stellar-cli 28.1.0 or later is necessary: 27.0.0 cannot simulate a call that
# touches an Aquarius testnet pool.

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/stellar_calls.sh"

need VAULT ADAPTER OPERATOR_ID READER_ID
REPORT=${REPORT:-safeguard-checks/report_aquarius.json}
READER=$READER_ID
SELL_AMOUNT=${SELL_AMOUNT:-200000000} # PARAM: risk parameter, set per deployment (20 XLM)
MIN_OUT_BPS=${MIN_OUT_BPS:-9900}      # PARAM: risk parameter, set per deployment (operator minimum)
net_init

OPERATOR=$(addr "$OPERATOR_ID")
[ "$(value "$VAULT" get_operator)" = "$OPERATOR" ] || die "OPERATOR_ID is not the operator of $VAULT"
CONFIG=$(json_value "$VAULT" get_config)
jq -e --arg a "$ADAPTER" '.allowed_routers | index($a)' <<<"$CONFIG" >/dev/null || die "ADAPTER is not in allowed_routers"
BASE=$(value "$VAULT" asset)
SAFE=$(jq -r .safe_asset <<<"$CONFIG")
CAP_BPS=$(jq -r .max_slippage_bps <<<"$CONFIG")
COOLDOWN=$(jq -r .cooldown_period <<<"$CONFIG")
POOL=$(value "$ADAPTER" pool)
TOKENS=$(json_value "$ADAPTER" tokens)
idx() { jq -r --arg t "$1" 'index($t)' <<<"$TOKENS"; }
BASE_IDX=$(idx "$BASE")
SAFE_IDX=$(idx "$SAFE")
[ "$BASE_IDX" != null ] && [ "$SAFE_IDX" != null ] || die "the pool does not hold the base and the safe asset"
POOL_FEE=$(value "$POOL" get_fee_fraction) # bps of amount_in
ONE=100000000000000

bal() { value "$1" balance --id "$2"; }
reserves() { json_value "$POOL" get_reserves; }
protocol_fees() { json_value "$POOL" get_protocol_fees; }
estimate() { value "$POOL" estimate_swap --in_idx "$1" --out_idx "$2" --in_amount "$3"; }
# Safe units that the oracle gives for base units, and the reverse.
SAFE_PRICE=$(value "$VAULT" safe_price --asset "$SAFE")
oracle_safe_for_base() { calc "$1 * $ONE / $SAFE_PRICE"; }
oracle_base_for_safe() { calc "$1 * $SAFE_PRICE / $ONE"; }

echo "Vault:   $VAULT"
echo "Adapter: $ADAPTER -> pool $POOL, tokens $TOKENS"
echo "Oracle:  1 safe unit = $(calc "scale=7; $SAFE_PRICE / $ONE") base units; cap $CAP_BPS bps"

# Stop when the pool is too far from the feed for this trade size.
est=$(estimate "$BASE_IDX" "$SAFE_IDX" "$SELL_AMOUNT")
fair=$(oracle_safe_for_base "$SELL_AMOUNT")
GAP_BPS=$(calc "($fair - $est) * 10000 / $fair")
echo "Pool:    $SELL_AMOUNT base gives $est safe; the oracle gives $fair ($GAP_BPS bps under)"
[ "$(calc "$GAP_BPS < $CAP_BPS - 20")" = 1 ] || die "the pool is $GAP_BPS bps under the feed for this size: align the pool first"
LIMITS=$(network_limits)
echo "Limits:  $LIMITS"
echo

RESULTS='[]'
one_trade() { # label, token_in, token_out, in_idx, out_idx, amount
  local label=$1 tin=$2 tout=$3 iin=$4 iout=$5 amount=$6
  local est min n vin vout ain aout rin pin res ev got hash fair floor_cap
  est=$(estimate "$iin" "$iout" "$amount")
  min=$(calc "$est * $MIN_OUT_BPS / 10000")
  n=$(value "$VAULT" get_nonce)
  vin=$(bal "$tin" "$VAULT"); vout=$(bal "$tout" "$VAULT")
  rin=$(reserves)
  pin=$(protocol_fees)
  res=$(measure "$VAULT" "$OPERATOR" execute_strategy --operator "$OPERATOR" --router "$ADAPTER" \
    --token_in "$tin" --token_out "$tout" --amount_in "$amount" --min_amount_out "$min" \
    --nonce "$n" --deadline "$FAR" --path '[]')
  echo "$label: resources $res"
  expect_sent "$label: trade sent" "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" \
    --router "$ADAPTER" --token_in "$tin" --token_out "$tout" --amount_in "$amount" \
    --min_amount_out "$min" --nonce "$n" --deadline "$FAR" --path '[]'
  hash=$LAST_TX
  [ "$SEND_RESULT" = ok ] || return 0
  ev=$(tx_events "$hash" "$VAULT")
  got=$(jq -r '[.[] | select(.[0][0] == "strategy")] | .[0][1].vec[4].i128 // "missing"' <<<"$ev")
  aout=$(calc "$(bal "$tout" "$VAULT") - $vout")
  ain=$(calc "$vin - $(bal "$tin" "$VAULT")")
  expect_eq "$label: nonce moves by one" "$((n + 1))" "$(value "$VAULT" get_nonce)"
  expect_eq "$label: vault pays amount_in" "$amount" "$ain"
  expect_eq "$label: vault output equals the event amount_out" "$got" "$aout"
  expect_eq "$label: output meets the operator minimum" true "$(if [ "$(calc "$aout >= $min")" = 1 ]; then echo true; else echo false; fi)"
  if [ "$tin" = "$BASE" ]; then fair=$(oracle_safe_for_base "$amount"); else fair=$(oracle_base_for_safe "$amount"); fi
  floor_cap=$(calc "$fair * (10000 - $CAP_BPS) / 10000")
  expect_eq "$label: output meets the oracle cap" true "$(if [ "$(calc "$aout >= $floor_cap")" = 1 ]; then echo true; else echo false; fi)"
  # The pool keeps the protocol part of its fee outside the reserves, in its
  # protocol fee count. The two moves together equal amount_in.
  expect_eq "$label: pool reserve and protocol fee grow by amount_in" "$amount" \
    "$(calc "$(reserves | jq -r ".[$iin]") - $(jq -r ".[$iin]" <<<"$rin") + $(protocol_fees | jq -r ".[$iin]") - $(jq -r ".[$iin]" <<<"$pin")")"
  expect_eq "$label: protocol fee is under the pool fee" true \
    "$(if [ "$(calc "$(protocol_fees | jq -r ".[$iin]") - $(jq -r ".[$iin]" <<<"$pin") <= ($amount * $POOL_FEE + 9999) / 10000")" = 1 ]; then echo true; else echo false; fi)"
  expect_eq "$label: pool output reserve falls by the output" "$aout" \
    "$(calc "$(jq -r ".[$iout]" <<<"$rin") - $(reserves | jq -r ".[$iout]")")"
  expect_eq "$label: adapter holds no base" 0 "$(bal "$BASE" "$ADAPTER")"
  expect_eq "$label: adapter holds no safe asset" 0 "$(bal "$SAFE" "$ADAPTER")"
  RESULTS=$(jq -c --arg l "$label" --arg h "$hash" --arg i "$amount" --arg o "$aout" --arg e "$est" \
    --argjson r "$res" --arg fee "$(cli tx fetch fee --hash "$hash" --output json 2>/dev/null | jq -r '.charged.fee // empty')" \
    '. + [{trade: $l, transaction: $h, amount_in: $i, amount_out: $o, pool_estimate: $e, resources: $r, fee_charged_stroops: $fee}]' <<<"$RESULTS")
  LAST_OUT=$aout
}

LAST_OUT=0
# A trade of an earlier run can still hold the cooldown. The wait has a bound.
sim "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" --router "$ADAPTER" --token_in "$BASE" \
  --token_out "$SAFE" --amount_in 1 --min_amount_out 0 --nonce "$(value "$VAULT" get_nonce)" --deadline "$FAR" --path '[]'
if [ "$SIM_RESULT" = 23 ] && [ "$COOLDOWN" -le 3600 ]; then
  note "cooldown of an earlier trade: wait $((COOLDOWN + 6)) s"
  sleep $((COOLDOWN + 6))
fi
one_trade "sell base for safe" "$BASE" "$SAFE" "$BASE_IDX" "$SAFE_IDX" "$SELL_AMOUNT"
BUY=$(calc "$LAST_OUT / 2")
if [ "$(calc "$BUY > 0")" = 1 ]; then
  # The cooldown of the vault runs from the first trade. The wait has a bound.
  if [ "$COOLDOWN" -gt 0 ] && [ "$COOLDOWN" -le 3600 ]; then sleep $((COOLDOWN + 6)); fi
  one_trade "buy base with safe" "$SAFE" "$BASE" "$SAFE_IDX" "$BASE_IDX" "$BUY"
else
  record "buy base with safe" "a trade" "no output from trade 1"
fi

finish "$(jq -c -n --arg v "$VAULT" --arg a "$ADAPTER" --arg p "$POOL" --arg g "$GAP_BPS" \
  --argjson lim "$LIMITS" --argjson t "$RESULTS" \
  '{vault: $v, adapter: $a, pool: $p, pool_gap_bps_before: ($g | tonumber), network_limits: $lim, trades: $t}')"
