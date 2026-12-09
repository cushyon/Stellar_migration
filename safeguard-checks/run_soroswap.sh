#!/usr/bin/env bash
# One real trade in each direction through the Soroswap adapter, and one trade
# that the oracle cap of the vault must refuse.
#
# Case 1 simulates a sale that is too large for the pair: its price impact puts
# the output under the oracle cap, so the vault must refuse it with 43. Trade 2
# sells the base asset for the safe asset. Trade 3 buys the base asset back with
# half of the output. After each sent trade the script checks the nonce, the
# balance moves of the vault, the strategy event, the pair reserves, and that the
# adapter holds nothing.
#
# The pair price must be near the oracle price. The script stops first when the
# pair is too far from the feed.
#
# Usage: safeguard-checks/run_soroswap.sh, with these variables:
#   NETWORK RPC_URL [STELLAR_BIN] [STELLAR_CONFIG_DIR] [REPORT]
#   VAULT ADAPTER OPERATOR_ID READER_ID
#   SELL_AMOUNT        base units for trade 2 (optional)
#   REFUSE_RESERVE_BPS size of case 1, bps of the base reserve of the pair (optional)
#   MIN_OUT_BPS        operator minimum, bps of the pair estimate (optional)

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/stellar_calls.sh"

need VAULT ADAPTER OPERATOR_ID READER_ID
REPORT=${REPORT:-safeguard-checks/report_soroswap.json}
READER=$READER_ID
SELL_AMOUNT=${SELL_AMOUNT:-100000000}         # PARAM: risk parameter, set per deployment (10 XLM)
REFUSE_RESERVE_BPS=${REFUSE_RESERVE_BPS:-500} # PARAM: risk parameter, set per deployment (5 % of the reserve)
MIN_OUT_BPS=${MIN_OUT_BPS:-9900}              # PARAM: risk parameter, set per deployment (operator minimum)
net_init

OPERATOR=$(addr "$OPERATOR_ID")
[ "$(value "$VAULT" get_operator)" = "$OPERATOR" ] || die "OPERATOR_ID is not the operator of $VAULT"
CONFIG=$(json_value "$VAULT" get_config)
jq -e --arg a "$ADAPTER" '.allowed_routers | index($a)' <<<"$CONFIG" >/dev/null || die "ADAPTER is not in allowed_routers"
BASE=$(value "$VAULT" asset)
SAFE=$(jq -r .safe_asset <<<"$CONFIG")
CAP_BPS=$(jq -r .max_slippage_bps <<<"$CONFIG")
COOLDOWN=$(jq -r .cooldown_period <<<"$CONFIG")
MAX_TRADE=$(jq -r .max_trade_size <<<"$CONFIG")
ROUTER=$(value "$ADAPTER" router)
PAIR=$(value "$(value "$ROUTER" get_factory)" get_pair --token_a "$BASE" --token_b "$SAFE")
TOKEN0=$(value "$PAIR" token_0)
ONE=100000000000000

bal() { value "$1" balance --id "$2"; }
# Reserve of one token in the pair.
reserve() {
  local r
  r=$(json_value "$PAIR" get_reserves)
  if [ "$1" = "$TOKEN0" ]; then jq -r '.[0]' <<<"$r"; else jq -r '.[1]' <<<"$r"; fi
}
estimate() { json_value "$ROUTER" router_get_amounts_out --amount_in "$3" --path "[\"$1\",\"$2\"]" | jq -r '.[-1]'; }
SAFE_PRICE=$(value "$VAULT" safe_price --asset "$SAFE")
fair_out() { # token_in, amount
  if [ "$1" = "$BASE" ]; then calc "$2 * $ONE / $SAFE_PRICE"; else calc "$2 * $SAFE_PRICE / $ONE"; fi
}
cap_line() { calc "$1 * (10000 - $CAP_BPS) / 10000"; }
yes_no() { if [ "$(calc "$1")" = 1 ]; then echo true; else echo false; fi; }

echo "Vault:   $VAULT"
echo "Adapter: $ADAPTER -> router $ROUTER, pair $PAIR"
echo "Oracle:  1 safe unit = $(calc "scale=7; $SAFE_PRICE / $ONE") base units; cap $CAP_BPS bps"
est=$(estimate "$BASE" "$SAFE" "$SELL_AMOUNT")
fair=$(fair_out "$BASE" "$SELL_AMOUNT")
GAP_BPS=$(calc "($fair - $est) * 10000 / $fair")
echo "Pair:    $SELL_AMOUNT base gives $est safe; the oracle gives $fair ($GAP_BPS bps under)"
[ "$(calc "$GAP_BPS < $CAP_BPS - 20")" = 1 ] || die "the pair is $GAP_BPS bps under the feed for this size: align the pair first"
echo

# A trade of an earlier run can still hold the cooldown. The wait has a bound.
sim "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" --router "$ADAPTER" --token_in "$BASE" \
  --token_out "$SAFE" --amount_in 1 --min_amount_out 0 --nonce "$(value "$VAULT" get_nonce)" --deadline "$FAR" --path '[]'
if [ "$SIM_RESULT" = 23 ] && [ "$COOLDOWN" -le 3600 ]; then
  note "cooldown of an earlier trade: wait $((COOLDOWN + 6)) s"
  sleep $((COOLDOWN + 6))
fi

# Case 1: a sale that moves the pair price past the oracle cap.
BIG=$(calc "$(reserve "$BASE") * $REFUSE_RESERVE_BPS / 10000")
[ "$(calc "$BIG <= $MAX_TRADE && $BIG <= $(bal "$BASE" "$VAULT")")" = 1 ] || die "case 1 needs $BIG base units: over max_trade_size or the vault balance"
big_est=$(estimate "$BASE" "$SAFE" "$BIG")
[ "$(calc "$big_est < $(cap_line "$(fair_out "$BASE" "$BIG")")")" = 1 ] ||
  die "a sale of $BIG gives $big_est, still over the oracle cap: raise REFUSE_RESERVE_BPS"
expect_code "large sale moves the pair past the oracle cap" 43 "$VAULT" "$OPERATOR_ID" execute_strategy \
  --operator "$OPERATOR" --router "$ADAPTER" --token_in "$BASE" --token_out "$SAFE" --amount_in "$BIG" \
  --min_amount_out 1 --nonce "$(value "$VAULT" get_nonce)" --deadline "$FAR" --path '[]'

RESULTS='[]'
LAST_OUT=0
one_trade() { # label, token_in, token_out, amount
  local label=$1 tin=$2 tout=$3 amount=$4 est min n vin vout rin rout ev got aout hash
  est=$(estimate "$tin" "$tout" "$amount")
  min=$(calc "$est * $MIN_OUT_BPS / 10000")
  n=$(value "$VAULT" get_nonce)
  vin=$(bal "$tin" "$VAULT"); vout=$(bal "$tout" "$VAULT")
  rin=$(reserve "$tin"); rout=$(reserve "$tout")
  expect_sent "$label: trade sent" "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" \
    --router "$ADAPTER" --token_in "$tin" --token_out "$tout" --amount_in "$amount" \
    --min_amount_out "$min" --nonce "$n" --deadline "$FAR" --path '[]'
  hash=$LAST_TX
  [ "$SEND_RESULT" = ok ] || return 0
  ev=$(tx_events "$hash" "$VAULT")
  got=$(jq -r '[.[] | select(.[0][0] == "strategy")] | .[0][1].vec[4].i128 // "missing"' <<<"$ev")
  aout=$(calc "$(bal "$tout" "$VAULT") - $vout")
  expect_eq "$label: nonce moves by one" "$((n + 1))" "$(value "$VAULT" get_nonce)"
  expect_eq "$label: vault pays amount_in" "$amount" "$(calc "$vin - $(bal "$tin" "$VAULT")")"
  expect_eq "$label: vault output equals the event amount_out" "$got" "$aout"
  expect_eq "$label: output meets the operator minimum" true "$(yes_no "$aout >= $min")"
  expect_eq "$label: output meets the oracle cap" true "$(yes_no "$aout >= $(cap_line "$(fair_out "$tin" "$amount")")")"
  expect_eq "$label: pair input reserve grows by amount_in" "$amount" "$(calc "$(reserve "$tin") - $rin")"
  expect_eq "$label: pair output reserve falls by the output" "$aout" "$(calc "$rout - $(reserve "$tout")")"
  expect_eq "$label: adapter holds no base" 0 "$(bal "$BASE" "$ADAPTER")"
  expect_eq "$label: adapter holds no safe asset" 0 "$(bal "$SAFE" "$ADAPTER")"
  RESULTS=$(jq -c --arg l "$label" --arg h "$hash" --arg i "$amount" --arg o "$aout" --arg e "$est" \
    '. + [{trade: $l, transaction: $h, amount_in: $i, amount_out: $o, pair_estimate: $e}]' <<<"$RESULTS")
  LAST_OUT=$aout
}

one_trade "sell base for safe" "$BASE" "$SAFE" "$SELL_AMOUNT"
BUY=$(calc "$LAST_OUT / 2")
if [ "$(calc "$BUY > 0")" = 1 ]; then
  # The cooldown of the vault runs from the last trade. The wait has a bound.
  if [ "$COOLDOWN" -gt 0 ] && [ "$COOLDOWN" -le 3600 ]; then sleep $((COOLDOWN + 6)); fi
  one_trade "buy base with safe" "$SAFE" "$BASE" "$BUY"
else
  record "buy base with safe" "a trade" "no output from the sale"
fi

finish "$(jq -c -n --arg v "$VAULT" --arg a "$ADAPTER" --arg r "$ROUTER" --arg p "$PAIR" --arg g "$GAP_BPS" \
  --arg big "$BIG" --arg bige "$big_est" --argjson t "$RESULTS" \
  '{vault: $v, adapter: $a, router: $r, pair: $p, pair_gap_bps_before: ($g | tonumber),
    refused_sale: {amount_in: $big, pair_estimate: $bige}, trades: $t}')"
