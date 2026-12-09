#!/usr/bin/env bash
# Staged safeguard scenarios of vault v4, on a test vault.
#
# The test vault uses the test oracle (contracts/test-oracle) and the test router
# (contracts/test-router). The script stages prices, fills and states that a real
# market cannot give on demand: a stale or deviating quote, a quote with no
# history, a crash under the floor, a bad fill. It changes the config, the roles,
# the pause state and the code lock of the vault. So it refuses to run unless the
# oracle of the vault is TEST_ORACLE and its routers include TEST_ROUTER.
#
# Shape: the base asset XLM is the risky leg, SAFE (the test USDC) is the safe
# leg, THIRD (TST) is a third allowed token. The test quotes are in USD with 14
# decimals. Each token is at 1.0 at the start.
#
# Each refusal is a simulation that must fail with its exact error code. Each
# accepted call is a transaction that must succeed. Any other result is a fail.
#
# Usage: safeguard-checks/run_scenarios.sh, with these variables:
#   NETWORK RPC_URL [STELLAR_BIN] [STELLAR_CONFIG_DIR] [REPORT]
#   VAULT TEST_ROUTER TEST_ORACLE XLM SAFE THIRD
#   OTHER_TOKEN    a token that is not in allowed_tokens
#   OTHER_ROUTER   a contract that is not in allowed_routers
#   ADMIN_ID NEXT_ADMIN_ID OPERATOR_ID GUARDIAN_ID USER_ID OUTSIDER_ID   identities
#   UPGRADE_HASH   an uploaded wasm hash for the upgrade cases (optional; the
#                  default is the wasm hash that the vault runs)
# Preconditions: USER_ID holds XLM and some THIRD, and has a trustline for SAFE and
# THIRD. TEST_ROUTER holds XLM and SAFE to pay the trades.

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/stellar_calls.sh"

need VAULT TEST_ROUTER TEST_ORACLE XLM SAFE THIRD OTHER_TOKEN OTHER_ROUTER \
  ADMIN_ID NEXT_ADMIN_ID OPERATOR_ID GUARDIAN_ID USER_ID OUTSIDER_ID
REPORT=${REPORT:-safeguard-checks/report_testvault.json}
READER=$USER_ID

# Values of this test. Each one is a value of the test vault, not of a product vault.
TEST_MAX_TRADE=1000000000 # PARAM: risk parameter, set per deployment (100 XLM)
TEST_SLIPPAGE_CAP=100     # PARAM: risk parameter, set per deployment (bps)
WIDE_SLIPPAGE_CAP=500     # PARAM: risk parameter, set per deployment (bps, the contract limit)
TEST_COOLDOWN=300         # PARAM: risk parameter, set per deployment (s)
TRADE=100000000           # PARAM: risk parameter, set per deployment (10 XLM)
USER_SEED=300000000       # PARAM: risk parameter, set per deployment (30 XLM)
FLOOR_MARGIN_BPS=50       # PARAM: risk parameter, set per deployment (value over the floor)
BAD_FILL_BPS=300          # PARAM: risk parameter, set per deployment (fill under the price)
ONE=100000000000000       # 1.0 with 14 decimals, as Reflector quotes
DEV_UP=110000000000000    # 1.10: 10 % from a history at 1.0, over each deviation limit

net_init
ADMIN=$(addr "$ADMIN_ID")
NEXT_ADMIN=$(addr "$NEXT_ADMIN_ID")
OPERATOR=$(addr "$OPERATOR_ID")
GUARDIAN=$(addr "$GUARDIAN_ID")
USER=$(addr "$USER_ID")
OUTSIDER=$(addr "$OUTSIDER_ID")

# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

STORED=$(json_value "$VAULT" get_config)
[ "$(jq -r .reflector_id <<<"$STORED")" = "$TEST_ORACLE" ] ||
  die "the oracle of $VAULT is not TEST_ORACLE: this script runs only on a test vault"
jq -e --arg r "$TEST_ROUTER" '.allowed_routers | index($r)' <<<"$STORED" >/dev/null ||
  die "TEST_ROUTER is not a router of $VAULT"
[ "$(jq -r .safe_asset <<<"$STORED")" = "$SAFE" ] || die "SAFE is not the safe asset of $VAULT"
SYM_XLM=$(jq -r --arg k "$XLM" '.asset_symbols[$k]' <<<"$STORED")
SYM_SAFE=$(jq -r --arg k "$SAFE" '.asset_symbols[$k]' <<<"$STORED")
SYM_THIRD=$(jq -r --arg k "$THIRD" '.asset_symbols[$k]' <<<"$STORED")
OFFSET=$(jq -r .decimals_offset <<<"$STORED")
RESTART_DELAY=$(jq -r .restart_delay <<<"$STORED")
STALENESS=$(jq -r .staleness <<<"$STORED")
LOCKIN=$(jq -r .lockin_bps <<<"$STORED")
FEE_BPS=$(jq -r .entry_fee_bps <<<"$STORED")
# The config of the test: the stored fixed fields, and the test values.
BASE_CFG=$(jq -c --arg x "$XLM" --arg s "$SAFE" --arg t "$THIRD" --arg r "$TEST_ROUTER" \
  --arg m "$TEST_MAX_TRADE" --argjson cap "$TEST_SLIPPAGE_CAP" \
  '.allowed_tokens = [$x, $s, $t] | .allowed_routers = [$r] | .max_trade_size = $m
   | .cooldown_period = 0 | .max_slippage_bps = $cap' <<<"$STORED")
cfg() { jq -c "$1" <<<"$BASE_CFG"; }
set_cfg() { must "$VAULT" "$ADMIN_ID" set_config --config "$(cfg "$1")"; }

quote() { # symbol, price, age, history
  must "$TEST_ORACLE" "$USER_ID" set_symbol --symbol "$1" --price "$2" --age "$3" --history "$4"
}
quotes_at_one() {
  must "$TEST_ORACLE" "$USER_ID" set --price "$ONE" --age 0 --history "$ONE"
  quote "$SYM_XLM" "$ONE" 0 "$ONE"
  quote "$SYM_SAFE" "$ONE" 0 "$ONE"
  quote "$SYM_THIRD" "$ONE" 0 "$ONE"
}
# The test router pays SAFE for XLM at price_bps (XLM for one SAFE, in bps), and
# pays slippage_bps under that price.
market() { must "$TEST_ROUTER" "$USER_ID" set_market --base "$XLM" --risky "$SAFE" --price_bps "$1" --slippage_bps "$2"; }
# price_bps of the router for an XLM quote, with SAFE at 1.0.
bps_for() { calc "10000 * $ONE / $1"; }
yes_no() { if [ "$(calc "$1")" = 1 ]; then echo true; else echo false; fi; }

nonce() { value "$VAULT" get_nonce; }
bal() { value "$1" balance --id "$2"; }
epoch() { json_value "$VAULT" get_epoch; }
supply() { value "$VAULT" total_supply; }

trade_sim() { # name, code, token_in, token_out, amount, min_out, [router], [operator identity], [nonce], [deadline]
  local op_id=${8:-$OPERATOR_ID}
  expect_code "$1" "$2" "$VAULT" "$op_id" execute_strategy --operator "$(addr "$op_id")" \
    --router "${7:-$TEST_ROUTER}" --token_in "$3" --token_out "$4" --amount_in="$5" \
    --min_amount_out "$6" --nonce "${9:-$(nonce)}" --deadline "${10:-$FAR}" --path '[]'
}
trade_sent() { # name, token_in, token_out, amount, min_out
  expect_sent "$1" "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" --router "$TEST_ROUTER" \
    --token_in "$2" --token_out "$3" --amount_in "$4" --min_amount_out "$5" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
trade_must() { # token_in, token_out, amount, min_out
  must "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" --router "$TEST_ROUTER" \
    --token_in "$1" --token_out "$2" --amount_in "$3" --min_amount_out "$4" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
# Amount of one token in a redeem_in_kind return value.
paid() { jq -r --arg t "$2" '[.[] | select(.[0] == $t) | .[1] | tonumber] | add // 0' <<<"$1"; }
# The wasm hash that a contract runs, from its code fetched onchain.
code_hash() {
  local tmp
  tmp=$(mktemp)
  cli contract fetch --id "$1" --out-file "$tmp" >/dev/null 2>&1 || die "cannot fetch the code of $1"
  shasum -a 256 "$tmp" | cut -d' ' -f1
  rm -f "$tmp"
}

echo "Vault:  $VAULT (test vault)"
echo "Router: $TEST_ROUTER   Test oracle: $TEST_ORACLE"

# --------------------------------------------------------------------------
# Start from a known state
# --------------------------------------------------------------------------

quotes_at_one
market 10000 0
if [ "$(value "$VAULT" paused)" = true ]; then must "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN"; fi
if [ "$(value "$VAULT" get_admin)" = "$NEXT_ADMIN" ]; then
  must "$VAULT" "$NEXT_ADMIN_ID" propose_admin --new_admin "$ADMIN"
  must "$VAULT" "$ADMIN_ID" accept_admin
fi
[ "$(value "$VAULT" get_admin)" = "$ADMIN" ] || die "ADMIN_ID is not the admin of $VAULT"
if [ "$(json_value "$VAULT" get_pending_admin)" != null ]; then must "$VAULT" "$ADMIN_ID" propose_admin --new_admin "$ADMIN"; fi
set_cfg .
CAP0=$(value "$VAULT" get_deposit_cap)
if [ "$(epoch | jq -r .stopped_at)" != 0 ]; then
  note "a stop of an earlier run is recorded: wait for restart_delay ($RESTART_DELAY s)"
  sleep $((RESTART_DELAY + 15))
  must "$VAULT" "$ADMIN_ID" start_epoch
fi
if [ "$(calc "$(bal "$VAULT" "$USER") < $USER_SEED")" = 1 ]; then
  must "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$USER_SEED" --receiver "$USER"
fi
if [ "$(epoch | jq -r .active)" != true ]; then must "$VAULT" "$ADMIN_ID" start_epoch; fi
if [ "$(bal "$THIRD" "$VAULT")" = 0 ]; then must "$THIRD" "$USER_ID" transfer --from "$USER" --to "$VAULT" --amount 1; fi
[ "$(calc "$(bal "$SAFE" "$TEST_ROUTER") >= $TEST_MAX_TRADE")" = 1 ] || die "TEST_ROUTER holds too little SAFE"
[ "$(calc "$(bal "$XLM" "$TEST_ROUTER") >= $TEST_MAX_TRADE")" = 1 ] || die "TEST_ROUTER holds too little XLM"
echo "Start: nonce $(nonce), XLM $(bal "$XLM" "$VAULT"), SAFE $(bal "$SAFE" "$VAULT"), THIRD $(bal "$THIRD" "$VAULT"), supply $(supply)"
echo

# --------------------------------------------------------------------------
# Access, replay, deadline, allowlists, trade size
# --------------------------------------------------------------------------

N=$(nonce)
trade_sim "caller is not the operator" 20 "$XLM" "$SAFE" "$TRADE" 1 "" "$OUTSIDER_ID"
trade_sim "nonce mismatch" 26 "$XLM" "$SAFE" "$TRADE" 1 "" "" $((N + 99))
trade_sim "deadline in the past" 27 "$XLM" "$SAFE" "$TRADE" 1 "" "" "$N" 1
trade_sim "token not in the allowlist" 21 "$OTHER_TOKEN" "$SAFE" "$TRADE" 1
trade_sim "router not in the allowlist" 29 "$XLM" "$SAFE" "$TRADE" 1 "$OTHER_ROUTER"
trade_sim "trade above max_trade_size" 22 "$XLM" "$SAFE" $((TEST_MAX_TRADE + 1)) 1
trade_sim "trade of zero" 22 "$XLM" "$SAFE" 0 0
trade_sim "trade of less than zero" 22 "$XLM" "$SAFE" -1 0

# --------------------------------------------------------------------------
# Realized price checks and cooldown
# --------------------------------------------------------------------------

market 10000 5000
trade_sim "output below min_amount_out" 24 "$XLM" "$SAFE" "$TRADE" $((TRADE * 99 / 100))
market 10000 $((TEST_SLIPPAGE_CAP * 2))
trade_sim "output below the oracle cap" 43 "$XLM" "$SAFE" "$TRADE" 1
market 10000 0
nav_before=$(value "$VAULT" total_assets)
safe_before=$(bal "$SAFE" "$VAULT")
N=$(nonce)
trade_sent "fair de-risk trade is accepted" "$XLM" "$SAFE" "$TRADE" $((TRADE * 99 / 100))
expect_eq "fair trade moves the nonce" $((N + 1)) "$(nonce)"
expect_eq "fair trade keeps the NAV" "$nav_before" "$(value "$VAULT" total_assets)"
expect_eq "fair trade pays SAFE at the price" "$TRADE" "$(calc "$(bal "$SAFE" "$VAULT") - $safe_before")"
set_cfg ".cooldown_period = $TEST_COOLDOWN"
trade_sim "second trade inside the cooldown" 23 "$XLM" "$SAFE" "$TRADE" 1
set_cfg .

# --------------------------------------------------------------------------
# Config bounds
# --------------------------------------------------------------------------

expect_code "config: slippage cap over its limit" 32 "$VAULT" "$ADMIN_ID" set_config \
  --config "$(cfg ".max_slippage_bps = $((WIDE_SLIPPAGE_CAP + 1))")"
expect_code "config: token list without the base" 32 "$VAULT" "$ADMIN_ID" set_config \
  --config "$(cfg ".allowed_tokens = [\"$SAFE\", \"$THIRD\"]")"
expect_code "config: restart_delay is fixed" 33 "$VAULT" "$ADMIN_ID" set_config \
  --config "$(cfg ".restart_delay = $((RESTART_DELAY + 1))")"
expect_code "config: decimals_offset is fixed" 33 "$VAULT" "$ADMIN_ID" set_config \
  --config "$(cfg ".decimals_offset = $((OFFSET == 0 ? 1 : OFFSET - 1))")"
expect_code "config: a held token cannot leave" 34 "$VAULT" "$ADMIN_ID" set_config \
  --config "$(cfg ".allowed_tokens = [\"$XLM\", \"$SAFE\"]")"
expect_code "deposit cap under zero" 32 "$VAULT" "$ADMIN_ID" set_deposit_cap --cap=-1
expect_auth "set_config by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN_ID" set_config --config "$BASE_CFG"

# --------------------------------------------------------------------------
# Two-step admin
# --------------------------------------------------------------------------

expect_code "accept_admin with no proposal" 35 "$VAULT" "$NEXT_ADMIN_ID" accept_admin
expect_auth "propose_admin by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN_ID" propose_admin --new_admin "$OUTSIDER"
expect_sent "admin proposes the next admin" "$VAULT" "$ADMIN_ID" propose_admin --new_admin "$NEXT_ADMIN"
expect_eq "pending admin is the proposed address" "\"$NEXT_ADMIN\"" "$(json_value "$VAULT" get_pending_admin)"
expect_auth "proposed address has no power before it accepts" "$VAULT" "$NEXT_ADMIN_ID" "$ADMIN_ID" set_deposit_cap --cap "$CAP0"
expect_sent "proposed address accepts" "$VAULT" "$NEXT_ADMIN_ID" accept_admin
expect_eq "admin moved at the acceptance" "$NEXT_ADMIN" "$(value "$VAULT" get_admin)"
expect_eq "acceptance removes the proposal" null "$(json_value "$VAULT" get_pending_admin)"
expect_auth "old admin has no power after the acceptance" "$VAULT" "$ADMIN_ID" "$NEXT_ADMIN_ID" set_deposit_cap --cap "$CAP0"
must "$VAULT" "$NEXT_ADMIN_ID" propose_admin --new_admin "$ADMIN"
must "$VAULT" "$ADMIN_ID" accept_admin
expect_eq "admin is back" "$ADMIN" "$(value "$VAULT" get_admin)"

# --------------------------------------------------------------------------
# Entry fee and deposit cap
# --------------------------------------------------------------------------

fee=$(calc "($TRADE * $FEE_BPS + 9999) / 10000")
preview=$(value "$VAULT" preview_deposit --assets "$TRADE")
net_shares=$(value "$VAULT" convert_to_shares --assets "$(calc "$TRADE - $fee")")
gross_shares=$(value "$VAULT" convert_to_shares --assets "$TRADE")
shares_before=$(bal "$VAULT" "$USER")
nav_before=$(value "$VAULT" total_assets)
expect_sent "deposit with the entry fee" "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
minted=$(calc "$(bal "$VAULT" "$USER") - $shares_before")
expect_eq "entry fee: shares equal preview_deposit" "$preview" "$minted"
expect_eq "entry fee: shares come from the assets minus the fee" "$net_shares" "$minted"
expect_eq "entry fee: fewer shares than with no fee" true "$(yes_no "$FEE_BPS > 0 && $gross_shares > $minted")"
expect_eq "entry fee: the fee stays in the vault" "$(calc "$nav_before + $TRADE")" "$(value "$VAULT" total_assets)"
nav=$(value "$VAULT" total_assets)
must "$VAULT" "$ADMIN_ID" set_deposit_cap --cap "$(calc "$nav + $TRADE")"
expect_eq "max_deposit is the room under the cap" "$TRADE" "$(value "$VAULT" max_deposit --receiver "$USER")"
expect_code "deposit over the cap" 49 "$VAULT" "$USER_ID" deposit --from "$USER" --assets $((TRADE * 2)) --receiver "$USER"
expect_auth "set_deposit_cap by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN_ID" set_deposit_cap --cap "$CAP0"
must "$VAULT" "$ADMIN_ID" set_deposit_cap --cap "$CAP0"

# --------------------------------------------------------------------------
# Pause: deposits and trades stop, exits stay open
# --------------------------------------------------------------------------

expect_code "pause by an address with no role" 25 "$VAULT" "$OUTSIDER_ID" pause --caller "$OUTSIDER"
expect_sent "guardian pauses" "$VAULT" "$GUARDIAN_ID" pause --caller "$GUARDIAN"
expect_code "paused: deposit is refused" 1000 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
expect_code "paused: mint is refused" 1000 "$VAULT" "$USER_ID" mint --from "$USER" --shares "$TRADE" --receiver "$USER"
trade_sim "paused: strategy trade is refused" 1000 "$XLM" "$SAFE" "$TRADE" 1
expect_sent "paused: withdraw works" "$VAULT" "$USER_ID" withdraw --owner "$USER" --assets 10000000 --receiver "$USER"
expect_sent "paused: redeem works" "$VAULT" "$USER_ID" redeem --owner "$USER" --shares 10000000 --receiver "$USER"
expect_sent "paused: redeem_in_kind works" "$VAULT" "$USER_ID" redeem_in_kind --owner "$USER" --shares 10000000 --receiver "$USER"
expect_sent "guardian unpauses" "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN"

# --------------------------------------------------------------------------
# redeem_in_kind before the stop: XLM first
# --------------------------------------------------------------------------

s=$(calc "$(bal "$VAULT" "$USER") / 10")
worth=$(value "$VAULT" convert_to_assets --shares "$s")
xlm_before=$(bal "$XLM" "$VAULT")
safe_before=$(bal "$SAFE" "$VAULT")
expect_sent "in kind, small exit: sent" "$VAULT" "$USER_ID" redeem_in_kind --owner "$USER" --shares "$s" --receiver "$USER"
out=$SEND_JSON
expect_eq "in kind, small exit: all in XLM, at the share value" "$worth" "$(paid "$out" "$XLM")"
expect_eq "in kind, small exit: no SAFE paid" 0 "$(paid "$out" "$SAFE")"
expect_eq "in kind, small exit: vault XLM falls by the payout" "$worth" "$(calc "$xlm_before - $(bal "$XLM" "$VAULT")")"
expect_eq "in kind, small exit: vault SAFE does not move" "$safe_before" "$(bal "$SAFE" "$VAULT")"

# --------------------------------------------------------------------------
# Oracle breaker on both legs, no history, stale quote
# --------------------------------------------------------------------------

E0=$(epoch)
# XLM leg: 10 % from its history.
quote "$SYM_XLM" "$DEV_UP" 0 "$ONE"
market "$(bps_for "$DEV_UP")" 0
trade_sim "XLM leg deviates: add risk refused" 41 "$SAFE" "$XLM" "$TRADE" 1
expect_code "XLM leg deviates: deposit refused" 41 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
expect_code "XLM leg deviates: withdraw waits" 41 "$VAULT" "$USER_ID" withdraw --owner "$USER" --assets 10000000 --receiver "$USER"
trade_sent "XLM leg deviates: de-risk trade passes" "$XLM" "$SAFE" 20000000 1
expect_eq "XLM leg deviates: the epoch does not move" "$E0" "$(epoch)"
# SAFE leg: 10 % from its history, XLM normal again.
quote "$SYM_XLM" "$ONE" 0 "$ONE"
quote "$SYM_SAFE" "$DEV_UP" 0 "$ONE"
market "$(calc "10000 * $DEV_UP / $ONE")" 0
trade_sim "SAFE leg deviates: add risk refused" 41 "$SAFE" "$XLM" "$TRADE" 1
expect_code "SAFE leg deviates: deposit refused" 41 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
trade_sent "SAFE leg deviates: de-risk trade passes" "$XLM" "$SAFE" 20000000 1
expect_eq "SAFE leg deviates: the epoch does not move" "$E0" "$(epoch)"
quote "$SYM_SAFE" "$ONE" 0 "$ONE"
market 10000 0
# No history for XLM.
quote "$SYM_XLM" "$ONE" 0 0
expect_code "no history: deposit refused" 51 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
trade_sim "no history: add risk refused" 51 "$SAFE" "$XLM" "$TRADE" 1
expect_code "no history: record_stop refused" 51 "$VAULT" "$USER_ID" record_stop
expect_sent "no history: withdraw works" "$VAULT" "$USER_ID" withdraw --owner "$USER" --assets 10000000 --receiver "$USER"
trade_sent "no history: de-risk trade passes" "$XLM" "$SAFE" 20000000 1
# Stale XLM quote: an error for every caller.
quote "$SYM_XLM" "$ONE" $((STALENESS + 100)) "$ONE"
expect_code "stale quote: deposit refused" 40 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
expect_code "stale quote: withdraw refused" 40 "$VAULT" "$USER_ID" withdraw --owner "$USER" --assets 10000000 --receiver "$USER"
trade_sim "stale quote: de-risk refused" 40 "$XLM" "$SAFE" 20000000 1
quote "$SYM_XLM" "$ONE" 0 "$ONE"
expect_eq "breaker cases leave the epoch as it was" "$E0" "$(epoch)"

# --------------------------------------------------------------------------
# Value floor, stop, latch, restart delay
# --------------------------------------------------------------------------

expect_code "record_stop over the floor" 47 "$VAULT" "$USER_ID" record_stop
# Bring the SAFE holding to a size that the floor case can use, at 1:1.
floor_units() { calc "$(epoch | jq -r .floor) * $(supply) / $ONE"; }
F=$(floor_units)
A=$(calc "2 * $F * $FLOOR_MARGIN_BPS / $BAD_FILL_BPS + 1")
[ "$(calc "$A <= $TEST_MAX_TRADE")" = 1 ] || die "the floor case needs a trade of $A, over max_trade_size"
for _ in 1 2 3 4 5; do
  y=$(bal "$SAFE" "$VAULT")
  if [ "$(calc "$y < $A + 50000000")" = 1 ]; then
    d=$(calc "$A + 100000000 - $y")
    if [ "$(calc "$d > $TEST_MAX_TRADE")" = 1 ]; then d=$TEST_MAX_TRADE; fi
    trade_must "$XLM" "$SAFE" "$d" 1
  elif [ "$(calc "$y > $F * 8 / 10")" = 1 ]; then
    d=$(calc "$y - $A - 100000000")
    if [ "$(calc "$d > $TEST_MAX_TRADE")" = 1 ]; then d=$TEST_MAX_TRADE; fi
    trade_must "$SAFE" "$XLM" "$d" 1
  else
    break
  fi
done
# The XLM price that puts the share value FLOOR_MARGIN_BPS over the floor.
X=$(bal "$XLM" "$VAULT")
Y=$(calc "$(bal "$SAFE" "$VAULT") + $(bal "$THIRD" "$VAULT")")
F=$(floor_units)
P=$(calc "($F * (10000 + $FLOOR_MARGIN_BPS) / 10000 - $Y) * $ONE / $X")
[ "$(calc "$P > 0")" = 1 ] || die "no XLM price puts the value just over the floor (XLM $X, other $Y, floor $F)"
quote "$SYM_XLM" "$P" 0 "$P"
market "$(bps_for "$P")" 0
FLOOR=$(epoch | jq -r .floor)
expect_eq "staged: value just over the floor" true "$(yes_no "$(value "$VAULT" share_value_safe) > $FLOOR")"
expect_eq "staged: strategy not stopped" false "$(value "$VAULT" strategy_stopped)"
set_cfg ".max_slippage_bps = $WIDE_SLIPPAGE_CAP"
market "$(bps_for "$P")" "$BAD_FILL_BPS"
trade_sim "add risk that breaks the floor" 28 "$SAFE" "$XLM" "$A" 1
market "$(bps_for "$P")" 0
set_cfg .
# Crash: 15 % more.
P2=$(calc "$P * 85 / 100")
quote "$SYM_XLM" "$P2" 0 "$P2"
market "$(bps_for "$P2")" 0
expect_eq "crash: strategy_stopped" true "$(value "$VAULT" strategy_stopped)"
expect_eq "crash: no stop is recorded yet" 0 "$(epoch | jq -r .stopped_at)"
expect_sent "crash: record_stop latches the stop" "$VAULT" "$USER_ID" record_stop
STOPPED_AT=$(epoch | jq -r .stopped_at)
expect_code "restart before restart_delay" 48 "$VAULT" "$ADMIN_ID" start_epoch
expect_eq "stop time is recorded" true "$(yes_no "$STOPPED_AT > 0")"
expect_eq "record_stop again returns the stored time" "$STOPPED_AT" "$(value "$VAULT" record_stop)"
trade_sim "stopped: add risk refused" 44 "$SAFE" "$XLM" 10000000 1
expect_code "stopped: deposit refused" 44 "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$TRADE" --receiver "$USER"
E1=$(epoch)
trade_sent "stopped: de-risk trade passes" "$XLM" "$SAFE" 20000000 1
expect_eq "stopped: de-risk writes no epoch value" "$E1" "$(epoch)"
s=$(calc "$(bal "$VAULT" "$USER") / 10")
sup=$(calc "$(supply) + 10^$OFFSET")
want_xlm=$(calc "$(bal "$XLM" "$VAULT") * $s / $sup")
want_safe=$(calc "$(bal "$SAFE" "$VAULT") * $s / $sup")
expect_sent "stopped: redeem_in_kind sent" "$VAULT" "$USER_ID" redeem_in_kind --owner "$USER" --shares "$s" --receiver "$USER"
expect_eq "stopped: in kind pays the XLM part pro rata" "$want_xlm" "$(paid "$SEND_JSON" "$XLM")"
expect_eq "stopped: in kind pays the SAFE part pro rata" "$want_safe" "$(paid "$SEND_JSON" "$SAFE")"
# The value recovers: the latch stays.
quote "$SYM_XLM" "$ONE" 0 "$ONE"
market 10000 0
expect_eq "recovered: the stop stays latched" true "$(value "$VAULT" strategy_stopped)"
expect_eq "recovered: the stop time does not move" "$STOPPED_AT" "$(epoch | jq -r .stopped_at)"
trade_sim "recovered: add risk still refused" 44 "$SAFE" "$XLM" 10000000 1
# Wait for the restart delay. Each wait has a bound.
wait_s=$((STOPPED_AT + RESTART_DELAY - $(date -u +%s) + 10))
if [ "$wait_s" -gt 0 ] && [ "$wait_s" -le $((RESTART_DELAY + 60)) ]; then sleep "$wait_s"; fi
restarted=no
for _ in 1 2 3 4 5 6; do
  if send "$VAULT" "$ADMIN_ID" start_epoch; then
    restarted=yes
    break
  fi
  [ "$SEND_RESULT" = 48 ] || break
  sleep 10
done
expect_eq "restart after restart_delay" yes "$restarted"
expect_eq "restart clears the stop" 0 "$(epoch | jq -r .stopped_at)"
expect_code "restart while live" 46 "$VAULT" "$ADMIN_ID" start_epoch
# Ratchet: a new high lifts the floor, a fall leaves it.
E2=$(epoch)
X=$(bal "$XLM" "$VAULT")
Y=$(calc "$(bal "$SAFE" "$VAULT") + $(bal "$THIRD" "$VAULT")")
PUP=$(calc "(($X + $Y) * (10000 + $LOCKIN + 500) / 10000 - $Y) * $ONE / $X")
quote "$SYM_XLM" "$PUP" 0 "$PUP"
market "$(bps_for "$PUP")" 0
trade_must "$XLM" "$SAFE" 10000000 1
FLOOR_UP=$(epoch | jq -r .floor)
expect_eq "new high lifts the floor" true "$(yes_no "$FLOOR_UP > $(jq -r .floor <<<"$E2")")"
quote "$SYM_XLM" "$ONE" 0 "$ONE"
market 10000 0
trade_must "$XLM" "$SAFE" 10000000 1
expect_eq "a fall never lowers the floor" "$FLOOR_UP" "$(epoch | jq -r .floor)"

# --------------------------------------------------------------------------
# redeem_in_kind before the stop: the rest in the other tokens
# --------------------------------------------------------------------------

worth=$(value "$VAULT" convert_to_assets --shares "$(bal "$VAULT" "$USER")")
for _ in 1 2 3 4 5; do
  x=$(bal "$XLM" "$VAULT")
  [ "$(calc "$x * 2 > $worth")" = 1 ] || break
  d=$(calc "$x - $worth / 2")
  if [ "$(calc "$d > $TEST_MAX_TRADE")" = 1 ]; then d=$TEST_MAX_TRADE; fi
  trade_must "$XLM" "$SAFE" "$d" 1
done
s=$(bal "$VAULT" "$USER")
worth=$(value "$VAULT" convert_to_assets --shares "$s")
xlm_before=$(bal "$XLM" "$VAULT")
expect_sent "in kind, large exit: sent" "$VAULT" "$USER_ID" redeem_in_kind --owner "$USER" --shares "$s" --receiver "$USER"
out=$SEND_JSON
expect_eq "in kind, large exit: all the XLM of the vault first" "$xlm_before" "$(paid "$out" "$XLM")"
expect_eq "in kind, large exit: the rest in SAFE" true "$(yes_no "$(paid "$out" "$SAFE") > 0")"
total=$(calc "$(paid "$out" "$XLM") + $(paid "$out" "$SAFE") + $(paid "$out" "$THIRD")")
expect_eq "in kind, large exit: at most the share value, less dust" true "$(yes_no "$total <= $worth && $total + 3 >= $worth")"

# --------------------------------------------------------------------------
# Upgrade and code lock
# --------------------------------------------------------------------------

HASH=${UPGRADE_HASH:-$(code_hash "$VAULT")}
# The auth check needs a simulation in record mode first. On a vault that an
# earlier run locked, that simulation stops with 36, so the case checks the lock.
if [ "$(value "$VAULT" code_locked)" = false ]; then
  expect_auth "upgrade by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN_ID" upgrade --new_wasm_hash "$HASH"
  expect_auth "lock_code by a non-admin" "$VAULT" "$OUTSIDER_ID" "$ADMIN_ID" lock_code
  expect_sent "admin locks the code" "$VAULT" "$ADMIN_ID" lock_code
else
  expect_code "upgrade by a non-admin on a locked vault" 36 "$VAULT" "$OUTSIDER_ID" upgrade --new_wasm_hash "$HASH"
  expect_code "lock_code a second time" 36 "$VAULT" "$ADMIN_ID" lock_code
fi
expect_eq "code_locked is true" true "$(value "$VAULT" code_locked)"
expect_code "upgrade after lock_code" 36 "$VAULT" "$ADMIN_ID" upgrade --new_wasm_hash "$HASH"

# --------------------------------------------------------------------------
# Put the vault back: quotes at 1.0, mostly XLM, test config
# --------------------------------------------------------------------------

quotes_at_one
market 10000 0
for _ in 1 2 3 4 5; do
  y=$(bal "$SAFE" "$VAULT")
  [ "$(calc "$y > 100000000")" = 1 ] || break
  d=$(calc "$y - 50000000")
  if [ "$(calc "$d > $TEST_MAX_TRADE")" = 1 ]; then d=$TEST_MAX_TRADE; fi
  trade_must "$SAFE" "$XLM" "$d" 1
done
set_cfg .
echo "End: nonce $(nonce), XLM $(bal "$XLM" "$VAULT"), SAFE $(bal "$SAFE" "$VAULT"), THIRD $(bal "$THIRD" "$VAULT"), supply $(supply)"

finish "$(jq -c -n --arg v "$VAULT" --arg r "$TEST_ROUTER" --arg o "$TEST_ORACLE" '{vault: $v, router: $r, oracle: $o}')"
