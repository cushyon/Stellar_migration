#!/usr/bin/env bash
# Stress run of vault v4: stage a market fall on a test vault, and let the real
# keeper react.
#
# It answers the question "does the protection work when the market falls?".
# The test oracle stages the price of XLM, the test router trades at that same
# price, and the keeper of the indexer runs one real cycle after each change.
# Each keeper cycle signs and sends its own transactions.
#
# Shape of the test vault: the base asset XLM is the risky leg, SAFE is the safe
# leg. The vault enforces a value floor, measured in SAFE.
#
# Each case is a value that the chain or the keeper table gives back. A failed
# call or an empty read never passes.
#
# The script changes the config, the quotes, the router price, the pause state
# and the epoch of the vault. So it refuses to run unless the oracle of the vault
# is TEST_ORACLE and its routers include TEST_ROUTER. At the end, also after a
# stop on an error, it puts back the stored config, the XLM quote at 1.0, the
# router price and no pause. A full run ends with the stop recorded, so the next
# run waits for restart_delay at its start.
#
# Needs:
#   - the strategy engine on STRATEGY_ENGINE_URL, with the floor and the lock-in
#     step of the vault config;
#   - INDEXER: the indexer folder with its packages installed. One keeper cycle
#     is one run of src/scripts/keeper-once.ts;
#   - DATABASE_URL: a migrated database of the indexer for the keeper rows, and psql.
#     The script deletes the keeper state row of this vault (table strategy_state);
#   - a vault with shares: the deploy script makes the seed deposit;
#   - the operator key in the identity OPERATOR_ID. Only the keeper process gets it;
#   - USER_ID holds XLM; TEST_ROUTER holds XLM and SAFE to pay the trades.
#
# Usage: safeguard-checks/run_stress.sh, with these variables:
#   NETWORK RPC_URL [STELLAR_BIN] [STELLAR_CONFIG_DIR] [REPORT]
#   VAULT TEST_ROUTER TEST_ORACLE XLM SAFE
#   ADMIN_ID OPERATOR_ID GUARDIAN_ID USER_ID   identities
#   DATABASE_URL INDEXER [STRATEGY_ENGINE_URL]

set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
. "$HERE/stellar_calls.sh"

need VAULT TEST_ROUTER TEST_ORACLE XLM SAFE ADMIN_ID OPERATOR_ID GUARDIAN_ID USER_ID DATABASE_URL INDEXER
REPORT=${REPORT:-safeguard-checks/report_stress.json}
READER=$USER_ID
ENGINE=${STRATEGY_ENGINE_URL:-http://localhost:8000}
command -v psql >/dev/null || { note "STOP: psql is necessary"; exit 2; }
[ -x "$INDEXER/node_modules/.bin/tsx" ] || { note "STOP: install the packages of $INDEXER first"; exit 2; }

# Values of this test. Each one is a value of the test vault, not of a product vault.
ONE=100000000000000          # 1.0 with 14 decimals, as Reflector quotes
START_NAV=1000000000         # PARAM: risk parameter, set per deployment (100 XLM at the start)
START_SAFE=50000000          # PARAM: risk parameter, set per deployment (5 SAFE at the start)
STRESS_MAX_TRADE=300000000   # PARAM: risk parameter, set per deployment (30 XLM: a large sale takes steps)
FALL_PRICE=70000000000000    # PARAM: risk parameter, set per deployment (XLM at 0.70)
RECOVER_PRICE=90000000000000 # PARAM: risk parameter, set per deployment (XLM back at 0.90)
STOP_MARGIN_BPS=1000         # PARAM: risk parameter, set per deployment (value under the floor at the crash)
KEEPER_DRIFT=100             # PARAM: risk parameter, set per deployment (KEEPER_DRIFT_BPS)
KEEPER_SLIPPAGE=50           # PARAM: risk parameter, set per deployment (KEEPER_SLIPPAGE_BPS)
MAX_CYCLES=4                 # keeper cycles of one phase, at most
net_init

OPERATOR=$(addr "$OPERATOR_ID")
GUARDIAN=$(addr "$GUARDIAN_ID")
USER=$(addr "$USER_ID")
STORED=$(json_value "$VAULT" get_config)
[ "$(jq -r .reflector_id <<<"$STORED")" = "$TEST_ORACLE" ] ||
  die "the oracle of $VAULT is not TEST_ORACLE: this script runs only on a test vault"
jq -e --arg r "$TEST_ROUTER" '.allowed_routers | index($r)' <<<"$STORED" >/dev/null ||
  die "TEST_ROUTER is not a router of $VAULT"
[ "$(jq -r .safe_asset <<<"$STORED")" = "$SAFE" ] || die "SAFE is not the safe asset of $VAULT"
[ "$(value "$VAULT" asset)" = "$XLM" ] || die "XLM is not the base asset of $VAULT"
[ "$(value "$VAULT" get_operator)" = "$OPERATOR" ] || die "OPERATOR_ID is not the operator of $VAULT"
[ "$(value "$VAULT" total_supply)" != 0 ] || die "$VAULT has no shares: make a deposit first"
SYM_XLM=$(jq -r --arg k "$XLM" '.asset_symbols[$k]' <<<"$STORED")
SYM_SAFE=$(jq -r --arg k "$SAFE" '.asset_symbols[$k]' <<<"$STORED")
STALENESS=$(jq -r .staleness <<<"$STORED")
RESTART_DELAY=$(jq -r .restart_delay <<<"$STORED")
FLOOR_BPS=$(jq -r .floor_bps <<<"$STORED")
DEVIATION=$(jq -r .deviation_bps <<<"$STORED")
[ "$RESTART_DELAY" -le 600 ] || die "restart_delay is $RESTART_DELAY s: use a test vault with a short delay"
# A SAFE quote at twice the deviation limit over its history.
DEV_SAFE=$(calc "$ONE * (10000 + 2 * $DEVIATION) / 10000")
# The stress config: the stored config with the test router only, no cooldown,
# and a smaller trade size.
STRESS_CFG=$(jq -c --arg r "$TEST_ROUTER" --arg m "$STRESS_MAX_TRADE" \
  '.allowed_routers = [$r] | .cooldown_period = 0 | .max_trade_size = $m' <<<"$STORED")

# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------

quote() { # symbol, price, age, history
  must "$TEST_ORACLE" "$USER_ID" set_symbol --symbol "$1" --price "$2" --age "$3" --history "$4"
}
# The test router pays SAFE for XLM at price_bps (XLM for one SAFE, in bps).
market() { # XLM price, SAFE price
  must "$TEST_ROUTER" "$USER_ID" set_market --base "$XLM" --risky "$SAFE" \
    --price_bps "$(calc "10000 * $2 / $1")" --slippage_bps 0
}
stage_xlm() { # XLM price: a fresh quote with its history at the same price, SAFE at 1.0
  quote "$SYM_XLM" "$1" 0 "$1"
  market "$1" "$ONE"
}
yes_no() { if [ "$(calc "$1")" = 1 ]; then echo true; else echo false; fi; }
same() { if [ "$1" = "$2" ]; then echo true; else echo false; fi; }
nonce() { value "$VAULT" get_nonce; }
bal() { value "$1" balance --id "$2"; }
epoch() { json_value "$VAULT" get_epoch; }
allocation() { # XLM as a share of the NAV, in %
  calc "scale=1; $(bal "$XLM" "$VAULT") * 100 / $(value "$VAULT" total_assets)"
}
trade_must() { # token_in, token_out, amount, min_out
  must "$VAULT" "$OPERATOR_ID" execute_strategy --operator "$OPERATOR" --router "$TEST_ROUTER" \
    --token_in "$1" --token_out "$2" --amount_in "$3" --min_amount_out "$4" \
    --nonce "$(nonce)" --deadline "$FAR" --path '[]'
}
# The XLM price that puts the share value STOP_MARGIN_BPS under the floor, with
# SAFE at 1.0.
stop_price() { # the XLM price now
  local x supply units other floor_units p
  x=$(bal "$XLM" "$VAULT")
  [ "$(calc "$x > 0")" = 1 ] || die "the vault holds no XLM: no XLM price can stage a stop"
  supply=$(value "$VAULT" total_supply)
  units=$(calc "$(value "$VAULT" share_value_safe) * $supply / $ONE")
  other=$(calc "$units - $x * $1 / $ONE")
  floor_units=$(calc "$(epoch | jq -r .floor) * $supply / $ONE")
  p=$(calc "($floor_units * (10000 - $STOP_MARGIN_BPS) / 10000 - $other) * $ONE / $x")
  [ "$(calc "$p > 0 && $p < $1")" = 1 ] ||
    die "no XLM price puts the value under the floor (XLM $x, other $other, floor $floor_units)"
  echo "$p"
}

# The secret key of the operator, for the keeper process only. Never print its output.
operator_secret() {
  if [ -n "${STELLAR_CONFIG_DIR:-}" ]; then
    "$STELLAR" keys secret "$OPERATOR_ID" --config-dir "$STELLAR_CONFIG_DIR"
  else
    "$STELLAR" keys secret "$OPERATOR_ID"
  fi
}

# One keeper cycle, with all its settings from this command. The operator key goes
# only into the environment of the keeper process. The script prints the decision
# lines of the keeper, and never a line that looks like a secret key.
CYCLE=0
keeper_cycle() {
  local out rc=0
  CYCLE=$((CYCLE + 1))
  out=$(cd "$INDEXER" &&
    STELLAR_NETWORK="$NETWORK" SOROBAN_RPC_URL="$RPC_URL" DATABASE_URL="$DATABASE_URL" \
      VAULT_CONTRACT_ID="$VAULT" BASE_ASSET_ID="$XLM" TESTNET_POOL_ALIGN=false \
      KEEPER_ENABLED=true KEEPER_DRY_RUN=false KEEPER_VAULT_ID="$VAULT" KEEPER_ROUTER_ID="$TEST_ROUTER" \
      KEEPER_RISKY_ASSET_ID="$XLM" KEEPER_OPERATOR_PUBLIC="$OPERATOR" \
      KEEPER_OPERATOR_SECRET="$(operator_secret 2>/dev/null)" \
      STRATEGY_ENGINE_URL="$ENGINE" KEEPER_REJECT_BACKOFF_SECONDS=0 \
      KEEPER_DRIFT_BPS="$KEEPER_DRIFT" KEEPER_SLIPPAGE_BPS="$KEEPER_SLIPPAGE" \
      node_modules/.bin/tsx src/scripts/keeper-once.ts 2>&1) || rc=$?
  { printf '%s\n' "$out" | grep -E '^\[(keeper|risk)\]' | grep -vE 'S[A-Z2-7]{55}' | sed "s/^/  cycle $CYCLE: /" >&2; } || true
  [ "$rc" -eq 0 ] ||
    die "keeper cycle $CYCLE failed (exit $rc): $(printf '%s\n' "$out" | grep -vE 'S[A-Z2-7]{55}' | grep -i error | head -1 | cut -c1-200)"
}
# Keeper cycles until one cycle moves no nonce. HELD: yes when that happened.
until_hold() { # most cycles
  local i n
  HELD=no
  for ((i = 1; i <= $1; i++)); do
    n=$(nonce)
    keeper_cycle
    if [ "$(nonce)" = "$n" ]; then
      HELD=yes
      return 0
    fi
  done
}

# The keeper table (strategy_run): one row for each decision of the keeper.
sql() { psql "$DATABASE_URL" -Atq -v ON_ERROR_STOP=1 -c "$1" 2>/dev/null || die "a read of the keeper table failed"; }
last_row() { sql "select coalesce(max(id), 0) from strategy_run"; }
rows() { # id, condition: the number of rows of the vault after the id
  sql "select count(*) from strategy_run where vault = '$VAULT' and id > $1 and ($2)"
}
row_tx() { # id, condition: the hash of the first such row
  sql "select coalesce(tx_hash, '') from strategy_run where vault = '$VAULT' and id > $1 and ($2) order by id limit 1"
}
last_decision() { # id: action, status and detail of the last row after the id
  sql "select action || ' ' || status || ': ' || coalesce(detail, '') from strategy_run
       where vault = '$VAULT' and id > $1 order by id desc limit 1"
}
held_on_drift() { # id
  local d
  d=$(last_decision "$1")
  case "$HELD:$d" in "yes:hold skipped: drift "*) echo yes ;; *) echo "no ($d)" ;; esac
}
SELL_OK="action = 'sell_risky' and status = 'submitted'"
BUY_OK="action = 'buy_risky' and status = 'submitted'"
STOP_OK="action = 'record_stop' and status = 'submitted'"

# Put the vault back when the script stops early. Best effort: it only notes a fault.
STAGED=""
put_back() {
  trap - EXIT
  [ -n "$STAGED" ] || return 0
  note "put the vault back: XLM quote at 1.0, router price, no pause, stored config"
  send "$TEST_ORACLE" "$USER_ID" set_symbol --symbol "$SYM_XLM" --price "$ONE" --age 0 --history "$ONE" || note "XLM quote: $SEND_RESULT"
  send "$TEST_ORACLE" "$USER_ID" set_symbol --symbol "$SYM_SAFE" --price "$ONE" --age 0 --history "$ONE" || note "SAFE quote: $SEND_RESULT"
  send "$TEST_ROUTER" "$USER_ID" set_market --base "$XLM" --risky "$SAFE" --price_bps 10000 --slippage_bps 0 ||
    note "router: $SEND_RESULT"
  send "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN" || note "unpause: $SEND_RESULT"
  send "$VAULT" "$ADMIN_ID" set_config --config "$STORED" || note "set_config: $SEND_RESULT"
}
trap put_back EXIT

# Start a new epoch after a recorded stop: wait for restart_delay (a bound wait).
restart_after_stop() {
  local at wait_s
  at=$(epoch | jq -r .stopped_at)
  wait_s=$((at + RESTART_DELAY - $(date -u +%s) + 10))
  if [ "$wait_s" -gt 0 ]; then
    [ "$wait_s" -le $((RESTART_DELAY + 60)) ] || wait_s=$((RESTART_DELAY + 60))
    note "a stop is recorded: wait $wait_s s for restart_delay"
    sleep "$wait_s"
  fi
  for _ in 1 2 3 4 5 6; do
    if send "$VAULT" "$ADMIN_ID" start_epoch; then return 0; fi
    [ "$SEND_RESULT" = 48 ] || break
    sleep 10
  done
  die "start_epoch failed: $SEND_RESULT"
}

# A fresh epoch at XLM 1.0: no ratchet step, and the value within 2 % of the
# start value. Else end the epoch with a staged stop and start a new one.
fresh_epoch() {
  local e v i f
  e=$(epoch)
  if [ "$(jq -r .active <<<"$e")" != true ]; then
    must "$VAULT" "$ADMIN_ID" start_epoch
    return 0
  fi
  if [ "$(jq -r .stopped_at <<<"$e")" = 0 ]; then
    v=$(value "$VAULT" share_value_safe)
    i=$(jq -r .initial <<<"$e")
    f=$(jq -r .floor <<<"$e")
    if [ "$(yes_no "$f * 10000 <= $i * $FLOOR_BPS + 10000 && ($v - $i)^2 * 2500 <= $i^2")" = true ]; then return 0; fi
    note "the live epoch is not fresh: stage a stop to end it"
    stage_xlm "$(stop_price "$ONE")"
    must "$VAULT" "$USER_ID" record_stop
    stage_xlm "$ONE"
  fi
  restart_after_stop
}

echo "Vault: $VAULT (test vault)   Oracle: $TEST_ORACLE   Router: $TEST_ROUTER"
curl -sf -m 5 "$ENGINE/health" >/dev/null || die "the strategy engine does not answer on $ENGINE"

# --------------------------------------------------------------------------
# Start state: fresh epoch at XLM 1.0, START_NAV, mostly XLM
# --------------------------------------------------------------------------

STAGED=yes
if [ "$STRESS_CFG" != "$STORED" ]; then must "$VAULT" "$ADMIN_ID" set_config --config "$STRESS_CFG"; fi
if [ "$(value "$VAULT" paused)" = true ]; then must "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN"; fi
quote "$SYM_SAFE" "$ONE" 0 "$ONE"
stage_xlm "$ONE"
fresh_epoch
sql "delete from strategy_state where vault = '$VAULT'" >/dev/null
missing=$(calc "$START_NAV - $(value "$VAULT" total_assets)")
if [ "$(calc "$missing > 0")" = 1 ]; then must "$VAULT" "$USER_ID" deposit --from "$USER" --assets "$missing" --receiver "$USER"; fi
for _ in 1 2 3 4 5 6; do
  y=$(bal "$SAFE" "$VAULT")
  [ "$(calc "$y > 2 * $START_SAFE")" = 1 ] || break
  d=$(calc "$y - $START_SAFE")
  if [ "$(calc "$d > $STRESS_MAX_TRADE")" = 1 ]; then d=$STRESS_MAX_TRADE; fi
  trade_must "$SAFE" "$XLM" "$d" 1
done
echo "Start: nonce $(nonce), NAV $(value "$VAULT" total_assets), XLM $(allocation)% of the NAV, epoch $(epoch)"
echo

# --------------------------------------------------------------------------
# 1. Calm market: the keeper trades to the engine target, then holds
# --------------------------------------------------------------------------

M=$(last_row)
until_hold "$MAX_CYCLES"
expect_eq "calm: the keeper reaches its target, then holds" yes "$(held_on_drift "$M")"
note "calm: XLM $(allocation)% of the NAV"

# --------------------------------------------------------------------------
# 2. XLM falls: the keeper sells XLM
# --------------------------------------------------------------------------

FALL="XLM -$(calc "100 - 100 * $FALL_PRICE / $ONE")%"
stage_xlm "$FALL_PRICE"
before=$(allocation)
M=$(last_row)
until_hold "$MAX_CYCLES"
after=$(allocation)
note "$FALL: XLM from $before% to $after% of the NAV"
FALL_SALE_TX=$(row_tx "$M" "$SELL_OK")
expect_eq "$FALL: the keeper sells XLM" true "$(yes_no "$after < $before && $(rows "$M" "$SELL_OK") > 0")" "$FALL_SALE_TX"
expect_eq "$FALL: no sale over max_trade_size" 0 "$(rows "$M" "action = 'sell_risky' and amount_in > $STRESS_MAX_TRADE")"
expect_eq "$FALL: the keeper buys nothing" 0 "$(rows "$M" "action = 'buy_risky'")"
expect_eq "$FALL: the keeper reaches its target, then holds" yes "$(held_on_drift "$M")"

# --------------------------------------------------------------------------
# 3. XLM recovers while the SAFE quote leaves its history: no buy
# --------------------------------------------------------------------------

quote "$SYM_XLM" "$RECOVER_PRICE" 0 "$RECOVER_PRICE"
quote "$SYM_SAFE" "$DEV_SAFE" 0 "$ONE"
market "$RECOVER_PRICE" "$DEV_SAFE"
n=$(nonce)
M=$(last_row)
keeper_cycle
expect_eq "SAFE quote off its history: no trade" "$n" "$(nonce)"
expect_eq "SAFE quote off its history: the keeper tries no buy" 0 "$(rows "$M" "action = 'buy_risky'")"
note "SAFE quote off its history: $(last_decision "$M")"
# The same market with a normal SAFE quote: the keeper buys. So the deviation
# alone stopped the buy.
quote "$SYM_SAFE" "$ONE" 0 "$ONE"
market "$RECOVER_PRICE" "$ONE"
M=$(last_row)
keeper_cycle
expect_eq "SAFE quote back: the keeper buys XLM" 1 "$(rows "$M" "$BUY_OK")" "$(row_tx "$M" "$BUY_OK")"

# --------------------------------------------------------------------------
# 4. Pause, then a crash under the floor: no trade, the keeper records the stop
# --------------------------------------------------------------------------

must "$VAULT" "$GUARDIAN_ID" pause --caller "$GUARDIAN"
STOP_PRICE=$(stop_price "$RECOVER_PRICE")
stage_xlm "$STOP_PRICE"
expect_eq "crash: the share value is at or under the floor" true "$(value "$VAULT" strategy_stopped)"
expect_eq "crash: no stop is recorded yet" 0 "$(epoch | jq -r .stopped_at)"
n=$(nonce)
M=$(last_row)
keeper_cycle
expect_eq "paused: the keeper sends no trade" "$n" "$(nonce)"
expect_eq "paused: the keeper holds" 1 "$(rows "$M" "action = 'hold' and detail = 'vault is paused'")"
STOP_TX=$(row_tx "$M" "$STOP_OK")
expect_eq "at the floor: the keeper sends record_stop itself" 1 "$(rows "$M" "$STOP_OK")" "$STOP_TX"
STOPPED_AT=$(epoch | jq -r .stopped_at)
expect_eq "the stop is recorded onchain (stopped_at > 0)" true "$(yes_no "$STOPPED_AT > 0")"
expect_code "restart before restart_delay" 48 "$VAULT" "$ADMIN_ID" start_epoch
must "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN"

# --------------------------------------------------------------------------
# 5. Stale quote: no trade, also on a stopped vault with XLM to sell
# --------------------------------------------------------------------------

quote "$SYM_XLM" "$STOP_PRICE" $((STALENESS + 600)) "$STOP_PRICE"
n=$(nonce)
M=$(last_row)
keeper_cycle
expect_eq "stale quote: the keeper sends no trade" "$n" "$(nonce)"
expect_eq "stale quote: the keeper holds" 1 "$(rows "$M" "action = 'hold' and detail = 'oracle unavailable'")"
expect_code "stale quote: the vault refuses a sale too" 40 "$VAULT" "$OPERATOR_ID" execute_strategy \
  --operator "$OPERATOR" --router "$TEST_ROUTER" --token_in "$XLM" --token_out "$SAFE" --amount_in 10000000 \
  --min_amount_out 1 --nonce "$(nonce)" --deadline "$FAR" --path '[]'
quote "$SYM_XLM" "$STOP_PRICE" 0 "$STOP_PRICE"

# --------------------------------------------------------------------------
# 6. Stopped: the keeper sells all the XLM in steps of max_trade_size
# --------------------------------------------------------------------------

X0=$(bal "$XLM" "$VAULT")
STEPS=$(calc "($X0 + $STRESS_MAX_TRADE - 1) / $STRESS_MAX_TRADE")
M=$(last_row)
until_hold $((STEPS + 2))
STOP_SALE_TX=$(row_tx "$M" "$SELL_OK")
expect_eq "stopped: the keeper sells all the XLM" 0 "$(bal "$XLM" "$VAULT")" "$STOP_SALE_TX"
expect_eq "stopped: one sale for each step of max_trade_size" "$STEPS" "$(rows "$M" "$SELL_OK")"
expect_eq "stopped: no sale over max_trade_size" 0 "$(rows "$M" "action = 'sell_risky' and amount_in > $STRESS_MAX_TRADE")"
expect_eq "stopped: the keeper buys nothing" 0 "$(rows "$M" "action = 'buy_risky'")"
expect_eq "stopped: with no XLM left, the keeper holds" \
  "hold skipped: the strategy has stopped and holds no risky asset" "$(last_decision "$M")"
expect_eq "stopped: the stop time does not move" "$STOPPED_AT" "$(epoch | jq -r .stopped_at)"
expect_code "stopped: a trade that adds risk is refused" 44 "$VAULT" "$OPERATOR_ID" execute_strategy \
  --operator "$OPERATOR" --router "$TEST_ROUTER" --token_in "$SAFE" --token_out "$XLM" --amount_in 10000000 \
  --min_amount_out 1 --nonce "$(nonce)" --deadline "$FAR" --path '[]'

# --------------------------------------------------------------------------
# Put the vault back: XLM quote at 1.0, router price, no pause, stored config
# --------------------------------------------------------------------------

STAGED=""
stage_xlm "$ONE"
if [ "$(value "$VAULT" paused)" = true ]; then must "$VAULT" "$GUARDIAN_ID" unpause --caller "$GUARDIAN"; fi
if [ "$(json_value "$VAULT" get_config)" != "$STORED" ]; then must "$VAULT" "$ADMIN_ID" set_config --config "$STORED"; fi
expect_eq "end: the config is the stored config" true "$(same "$STORED" "$(json_value "$VAULT" get_config)")"
expect_eq "end: the vault is not paused" false "$(value "$VAULT" paused)"
echo "End: nonce $(nonce), NAV $(value "$VAULT" total_assets), epoch $(epoch)"

finish "$(jq -c -n --arg v "$VAULT" --arg o "$TEST_ORACLE" --arg r "$TEST_ROUTER" \
  --arg a "$FALL_SALE_TX" --arg b "$STOP_TX" --arg c "$STOP_SALE_TX" \
  '{vault: $v, oracle: $o, router: $r, keeper_transactions: {fall_sale: $a, record_stop: $b, first_stop_sale: $c}}')"
