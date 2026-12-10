# CushionStellar

Strategy vaults with a value floor on Stellar. This repo contains:

- A **Next.js frontend** - vault page, wallet connection, deposit and withdraw
- **Soroban smart contracts** - the vault (a SEP-41 share token with a vault interface based on SEP-56 and onchain trade checks) and two DEX adapters
- An **indexer** - Fastify API and poller that turns onchain events into vault metrics, with the keeper that sends the trades
- A **strategy engine** - Python service that computes the target allocation, with its backtest
- **Safeguard checks** - scripts that check the onchain safeguards against a deployed vault

**Security status.** The contracts have had no independent security audit yet. The vault has a deposit cap. The admin can replace the code of the vault until it calls `lock_code` (see [Upgrade and code lock](#upgrade-and-code-lock)).

## Architecture overview

A user deposits the base asset and receives shares. In the deployments of this repo, the vault holds XLM (the base asset) and USDC (the safe asset). Each deployment sets its tokens. A keeper moves value between the two with `execute_strategy`, through an allowlisted DEX adapter. The vault does not trust the keeper: it checks each trade onchain, with prices from the Reflector feed.

- **Frontend**: Next.js 15 / React 19 / TypeScript / Tailwind CSS / Stellar Wallets Kit
- **Contracts**: Rust / Soroban SDK 28.0.0 / `wasm32v1-none` target
- **Indexer and keeper**: Node.js / Fastify / Prisma / Postgres / node-cron
- **Strategy engine**: Python / FastAPI
- **State management**: Zustand + Immer for wallet state
- **UI primitives**: Radix UI

## Project structure

```
src/                          → Frontend (Next.js app router)
  app/                        → Pages: the root redirects to the vault page vaults/[vaultId]
  components/                 → Vault page components, wallet components (stellar/), UI primitives (ui/)
  config/                     → Network config and its checks at build time
  content/                    → Texts of the app
  hooks/ services/ lib/       → Onchain reads, indexer client, transaction build and send, error table
  stores/                     → Wallet store (Zustand)

contracts/
  strategy-vault/src/
    lib.rs                    → Public contract interface
    vault.rs                  → Share math, NAV of all held tokens, payouts
    strategy.rs               → Trade execution and its checks
    floor.rs                  → Value floor: epoch, ratchet, stop
    oracle.rs                 → Reflector (SEP-40) price reads and their checks
    fees.rs                   → Management, performance and entry fees
    config_bounds.rs          → Limits of each config value
    storage.rs                → Storage keys, StrategyConfig, TTL rules
    events.rs                 → Event schema (#[contractevent])
    errors.rs                 → Error codes
    test.rs                   → Tests
  aquarius-adapter/           → Swap adapter for one Aquarius pool
  soroswap-adapter/           → Swap adapter for the Soroswap router
  test-router/                → Testnet-only router for the safeguard checks (not a DEX)
  test-oracle/                → Testnet-only SEP-40 feed for the safeguard checks

indexer/                      → API, event ingest, keeper, alerts, referral (Fastify, Prisma, Postgres)
cppi-engine/                  → Strategy engine (FastAPI): CPPI allocation with ratchet steps, and its backtest
safeguard-checks/             → Scripts that check the onchain safeguards on a deployed vault
deployment/                   → Deploy script and its parameter files
```

## Smart contracts

| Contract | Role |
|---|---|
| `contracts/strategy-vault` | The vault: share token, deposits, exits, trade checks, value floor, fees |
| `contracts/aquarius-adapter` | Swaps through one Aquarius pool, fixed at deployment |
| `contracts/soroswap-adapter` | Swaps through the Soroswap router, fixed at deployment |
| `contracts/test-router`, `contracts/test-oracle` | Testnet only. They exist for the safeguard checks |

### Standards

**SEP-41 (token).** The shares are a token: `balance`, `total_supply`, `name`, `symbol`, `decimals`, `transfer`, `approve`, `allowance`, `transfer_from`, `burn`, `burn_from`. One share has the decimals of the base asset plus `decimals_offset`. One difference: `approve` accepts an expiration ledger in the past, and the allowance then reads as 0.

**SEP-40 (oracle).** The vault reads the Reflector price feed. It never accepts a price from a caller.

**SEP-56 (vault).** The vault has the function set and the rounding of SEP-56: `deposit`, `mint`, `withdraw`, `redeem`, `total_assets`, and the `convert_*`, `max_*` and `preview_*` views. Rounding favors the vault: down on deposit and redeem, up on withdraw and mint. The vault does not have the exact SEP-56 signatures. A client that calls the signatures of the SEP-56 text (v0.1.2, status Final Comment Period, last update 2026-11-16) cannot call this vault directly. The differences:

| Point | SEP-56 v0.1.2 | This vault |
|---|---|---|
| Asset view | `query_asset()` | `asset()` |
| Arguments | `deposit(assets, receiver, from, operator)`, `mint(shares, receiver, from, operator)`, `withdraw(assets, receiver, owner, operator)`, `redeem(shares, receiver, owner, operator)` | `deposit(from, assets, receiver)`, `mint(from, shares, receiver)`, `withdraw(owner, assets, receiver)`, `redeem(owner, shares, receiver)`. There is no `operator` argument: `from` or `owner` signs the call |
| `deposit` event | topics `[deposit, operator, from, receiver]`, data map `{assets, shares}` | topics `[deposit, from, receiver]`, data vec `[assets, shares]` |
| `withdraw` event | topics `[withdraw, operator, receiver, owner]`, data map `{assets, shares}` | topics `[withdraw, owner, receiver]`, data vec `[assets, shares]` |
| `total_assets()` | The balance of the underlying asset | The NAV in base units: the base balance plus each other held token at the oracle price. The call fails when a price check fails |
| `max_withdraw`, `max_redeem` | Limited by the shares of the owner | Also limited by the base balance of the vault, because `withdraw` and `redeem` pay only the base asset |
| Other exit | None | `redeem_in_kind(owner, shares, receiver)` |

### Roles

| Role | Calls |
|---|---|
| Admin | `set_config` (inside the limits of the code), `set_operator`, `set_guardian`, `set_fee_recipient`, `set_deposit_cap`, `propose_admin`, `start_epoch`, `upgrade`, `lock_code`, `pause`, `unpause` |
| Operator | `execute_strategy` |
| Guardian | `pause`, `unpause` |
| Fee recipient | No call. It receives the fee shares |
| Anyone | `deposit` and `mint` with the signature of `from`, `withdraw`, `redeem` and `redeem_in_kind` with the signature of `owner`, the share token calls, `collect_fees`, `record_stop`, the views |

- The admin is trusted. It can change the config inside the limits, also the price feed and the adapters. It can replace the code until it calls `lock_code`.
- The operator is not trusted with funds. A holder of the operator key can only send trades that pass each check below.
- The guardian can stop deposits and trades. It cannot stop an exit.
- A new admin must accept the role: `propose_admin`, then `accept_admin` from the proposed address.

### Deposits

`deposit(from, assets, receiver)` and `mint(from, shares, receiver)` take the base asset and mint shares. The steps of `deposit`, in order:

1. A pause refuses the call (1000).
2. `from` signs. An amount of 0 or less fails (10 for `deposit`, 13 for `mint`).
3. The vault reads the NAV on strict prices (40, 41, 42, 51; see [Oracle](#oracle)).
4. The vault collects the pending fees.
5. After the stop, or with the share value at or under the floor, the call fails (44).
6. The total assets after the deposit, the entry fee included, must stay within the deposit cap (49). A cap of 0 closes deposits.
7. The entry fee is `entry_fee_bps` of the assets, rounded up. It stays in the vault, for the holders. The shares come from the assets after the fee. A deposit that gives 0 shares fails (10).

`mint` computes its assets, with the entry fee, before the cap check. `max_deposit` gives the room under the cap. It gives 0 during a pause, after the stop, at or under the floor, on a price error, and when the cap is full. `preview_deposit` and `preview_mint` include the entry fee.

The share math uses a virtual offset (`decimals_offset`) against share inflation and rounding attacks on an empty vault.

### Exits

- `withdraw(owner, assets, receiver)` and `redeem(owner, shares, receiver)` pay the base asset only. They cannot pay more than the base balance of the vault. `max_withdraw` and `max_redeem` give the limit.
- `redeem_in_kind(owner, shares, receiver)` is open in each state, also during a pause. Before the stop, it pays the value of the shares in the base asset first. The part over the base balance comes as the same fraction of each other allowed token. After the stop, it pays the part of each held token that the shares own, with no swap. It returns the list of paid amounts.
- A receiver must be able to receive each paid token. For USDC, the receiver needs a trustline.

No fee applies to an exit. A pause does not block an exit.

An exit needs a valid price when the vault holds a token other than the base asset: the price must be fresh and inside the deviation limit. While the feed gives no such price, an exit waits. This version has no exit without a price.

### Strategy trades

`execute_strategy(operator, router, token_in, token_out, amount_in, min_amount_out, nonce, deadline, path)` runs one swap. A trade whose `token_out` is the safe asset removes risk. Each other trade adds risk. The checks, in order:

| # | Check | Error |
|---|---|---|
| 1 | The vault is not paused | 1000 |
| 2 | The operator signs, and it is the stored operator | 20 |
| 3 | `nonce` equals the stored nonce | 26 |
| 4 | The ledger time is not after `deadline` | 27 |
| 5 | Both tokens are in `allowed_tokens` | 21 |
| 6 | The router is in `allowed_routers` | 29 |
| 7 | `amount_in` is above 0 and at most `max_trade_size` | 22 |
| 8 | `cooldown_period` has passed since the last trade | 23 |
| 9 | No stop is recorded, for a trade that adds risk | 44 |
| 10 | The vault reads the prices and the NAV: strict prices for a trade that adds risk, de-risk prices for a trade into the safe asset (see [Oracle](#oracle)) | 40, 42. Also 41, 51 for a trade that adds risk |
| 11 | The swap runs. The vault measures the change of its own balance of `token_out` | |
| 12 | The output is at least `min_amount_out` (the minimum of the operator) | 24 |
| 13 | The output is at least the oracle value of the input minus `max_slippage_bps`. The operator cannot loosen this cap | 43 |
| 14 | An epoch is live (45). On checked prices, a new high before the trade first raises the floor. For a trade that adds risk: the share value before the trade is above the floor (44), and the share value after it is at or above the floor (28) | 45, 44, 28 |
| 15 | The vault stores the new nonce and the time, and emits `strategy` with `nav_before` and `nav_after` | |

A trade that removes risk passes with a price that has no reference or is outside the deviation limit, so that the vault can sell in a fast fall. It still needs a fresh price, the minimum of the operator and the oracle cap. A pause blocks each trade. The vault does not use `path`: the adapter sets the route.

### Oracle

For a price, the vault reads `lastprice` and `prices(asset, 6)` of the Reflector feed for the token and for the base asset, and divides the two USD prices. No price, a price of 0 or less, a quote dated in the future, or a token with no symbol is an error (42). A quote older than `staleness` is an error (40). Both apply to each caller. A price takes the worse status of its two legs.

The deviation check compares the last price with a reference. The reference is the mean of the records that are older than the last price, have a price above 0, and are at most 3,600 s older. With fewer than 3 such records, the price has no reference. The Reflector feeds of testnet and mainnet answer `prices(asset, 6)` with the last price and 6 older records, 300 s apart (read on 2026-12-09), so the reference covers the 30 minutes before the last price. The price deviates when it is more than `deviation_bps` away from the reference.

| Use | Calls | No reference | Deviation |
|---|---|---|---|
| Strict | `deposit`, `mint`, `collect_fees`, `start_epoch`, `record_stop`, trades that add risk, and the views `preview_deposit`, `preview_mint`, `max_deposit`, `safe_price` | error 51 | error 41 |
| Exit | `withdraw`, `redeem`, `redeem_in_kind`, and the views `total_assets`, `convert_to_shares`, `convert_to_assets`, `max_withdraw`, `max_redeem`, `preview_withdraw`, `preview_redeem`, `share_value_safe`, `strategy_stopped` | passes | error 41 |
| De-risk | trades into the safe asset, and the view `de_risk_state` | passes | passes |

A "checked" price has a reference and is inside the limit. The vault writes the floor or the stop only when each price of the call is checked. With another price, a trade into the safe asset or a `redeem_in_kind` passes and does not write the epoch.

### Value floor, stop and epoch

The vault measures the value of one share in the safe asset.

- **Epoch.** The admin starts an epoch with `start_epoch`. The vault needs shares (50). The floor is `floor_bps` of the share value at that moment.
- **Ratchet.** The floor rises only in a trade on checked prices. When the share value is a new high that clears one more step of `lockin_bps` of the start value, the floor rises by that step. The floor never goes down inside an epoch. A `lockin_bps` of 0 disables the ratchet.
- **Stop.** The strategy stops when the share value is at or under the floor. The vault records the stop when a call sees this on checked prices: `record_stop` (anyone can call it), a trade into the safe asset, or `redeem_in_kind`.
- **Restart.** A recorded stop stays until one of two events. `start_epoch` clears it, but only after `restart_delay` (48). The burn of the last share ends the epoch and clears the stop: the next `start_epoch` then needs no delay. A live epoch cannot restart (46).

| Call | No epoch | Live epoch | Stopped |
|---|---|---|---|
| `deposit`, `mint` | yes | yes while the share value is above the floor, else 44 | 44 |
| `withdraw`, `redeem` | yes | yes | yes |
| `redeem_in_kind` | base asset first | base asset first. At or under the floor: pro rata. On checked prices the stop is recorded | pro rata |
| Trade that adds risk | 45 | yes, with check 14 | 44 |
| Trade into the safe asset | 45 | yes. On checked prices, the stop is recorded when the share value before or after the trade is at or under the floor | yes, the floor does not move |
| `collect_fees` | yes | yes | yes |
| `start_epoch` | yes, with shares | 46 | after `restart_delay`, else 48 |
| `record_stop` | 45 | records the stop, or 47 when the value is above the floor | returns the stored time |

Views: `get_epoch`, `share_value_safe`, `strategy_stopped`, `de_risk_state`.

**What the floor does not do.** The vault does not sell by itself. The keeper sends the trades into the safe asset. In a fast fall, during a pause, or while the keeper or the price feed is down, the share value can go under the floor. The floor limits the trades that add risk, and it sets the level of the stop. It is not a guarantee of the share value.

### Pause

The guardian or the admin calls `pause(caller)` and `unpause(caller)`. A pause blocks `deposit`, `mint` and `execute_strategy`. It does not block `withdraw`, `redeem`, `redeem_in_kind`, `record_stop`, `collect_fees` or the share token calls.

### Fees

- **Management fee**: `mgmt_fee_bps` of the NAV for each year, by time.
- **Performance fee**: `perf_fee_bps` of the gain of the share price above a high-water mark. The share price is in the base asset (XLM). When XLM falls while the vault holds USDC, the share price in XLM goes up. A performance fee can then apply while the value in US dollars is lower.
- **Entry fee**: `entry_fee_bps` of each deposit. It stays in the vault and goes to no address. It pays the holders for a deposit at a late oracle price.

The vault pays the management fee and the performance fee as new shares for the fee recipient. `collect_fees` is open to anyone. The fee step also runs in `deposit`, `mint` and `start_epoch`, before the share value is used. `withdraw` and `redeem` do not run it. After each deposit, the high-water mark becomes the larger of the mark and the new share price, so a deposit is never charged as a gain.

### Upgrade and code lock

- `upgrade(new_wasm_hash)`: the admin replaces the code of the vault with an uploaded Wasm. The address, the storage and the balances stay. The new code runs from the next call. The constructor does not run again. The call has no pause check, so that a fix is possible in each state.
- `lock_code()`: the admin removes this power for ever. No call can clear the lock. After it, `upgrade` fails (36).
- `code_locked()` gives the state. Each upgrade emits `upgraded` with the new hash. The lock emits `code_locked`.
- The adapters have no owner, no setter and no upgrade entry point.

The network does not check that the new code is a vault. A wrong code can break the vault for ever. The procedure for an upgrade:

1. Build the new code from a tagged commit. Record the sha256 of the Wasm.
2. Upload the Wasm with `stellar contract upload`. The upload does not change the vault.
3. Upgrade a testnet vault to the same hash. Read back the config, the supply and one balance. Run one deposit and one withdrawal.
4. Each signer of the admin checks the hash. The hash is an argument of the call, so each signer signs the exact code.
5. The admin calls `upgrade`. Read the code hash and the state of the vault again.

This version holds no migration code. A later version that changes a stored type must bring its migration step.

### Storage life

The vault extends an entry to 3,110,400 ledgers (about 180 days) when its life is at or under 518,400 ledgers (about 30 days). The constructor, `accept_admin` and each call that the operator, the admin or the guardian signs extend the instance and the code. A user call extends only the balance or the allowance that it uses. The `keepAlive` step of the indexer also extends the instance and the code from outside, with the operator key.

### Event schema (the indexer is built against it)

| Event | Topics | Data |
|---|---|---|
| `deposit` | `[deposit, from: Address, receiver: Address]` | vec `[assets: i128, shares: i128]` |
| `withdraw` | `[withdraw, owner: Address, receiver: Address]` | vec `[assets: i128, shares: i128]` |
| `transfer` | `[transfer, from: Address, to: Address]` | `amount: i128` |
| `approve` | `[approve, from: Address, spender: Address]` | vec `[amount: i128, expiration_ledger: u32]` |
| `burn` | `[burn, from: Address]` | `amount: i128` |
| `fees` | `[fees, recipient: Address]` | vec `[mgmt_fee: i128, perf_fee: i128, shares_minted: i128]` |
| `strategy` | `[strategy, operator: Address]` | vec `[nonce: u64, token_in: Address, token_out: Address, amount_in: i128, amount_out: i128, nav_before: i128, nav_after: i128]` |
| `config` | `[config, admin: Address]` | the full `StrategyConfig` (a map) |
| `role_set` | `[role_set, role: Symbol]` | vec `[previous: Option<Address>, new: Address]` |
| `admin_proposed` | `[admin_proposed, admin: Address]` | vec `[pending: Option<Address>]` |
| `epoch` | `[epoch, kind: Symbol]` | vec `[value: i128, initial: i128, hwm: i128, floor: i128, stopped_at: u64]` |
| `deposit_cap` | `[deposit_cap, admin: Address]` | vec `[previous: Option<i128>, new: i128]` |
| `upgraded` | `[upgraded, admin: Address]` | `new_wasm_hash: BytesN<32>` |
| `code_locked` | `[code_locked, admin: Address]` | empty vec `[]` |
| `paused` / `unpaused` | `[paused]` / `[unpaused]` (OZ Pausable) | empty map `{}` |

- `deposit` carries the assets before the entry fee. `mint` emits `deposit` too.
- `redeem_in_kind` emits `withdraw`. Its `assets` field is the value of the burned shares in base units at the oracle price, because the payout can hold several tokens.
- `role_set`: `role` is `admin`, `operator`, `guardian` or `fee_recipient`. `previous` is void when the constructor sets the role.
- `epoch`: `kind` is `start`, `stop` or `end`. The four values are share values in the safe asset, scaled by 10^14. `stopped_at` is the ledger time of the stop, or 0. At `end`, `value` is 0 and the other fields are those of the epoch that ends.
- The constructor emits `role_set` for each role, `config` and `deposit_cap`.
- A refused call emits no event: Soroban drops the events of a failed transaction. The error code of the failed transaction is the record.

### Error codes

| Code | Name | Code | Name |
|---|---|---|---|
| 10 | `InvalidDepositAmount` | 32 | `InvalidConfig` |
| 11 | `InvalidWithdrawAmount` | 33 | `ImmutableConfig` |
| 12 | `InsufficientShares` | 34 | `TokenStillHeld` |
| 13 | `InvalidMintAmount` | 35 | `NoPendingAdmin` |
| 14 | `InvalidRedeemAmount` | 36 | `CodeLocked` |
| 15 | `InsufficientAllowance` | 40 | `OracleStale` |
| 16 | `InsufficientBalance` | 41 | `OracleDeviation` |
| 20 | `UnauthorizedOperator` | 42 | `PriceUnavailable` |
| 21 | `TokenNotAllowed` | 43 | `SlippageCapExceeded` |
| 22 | `TradeSizeExceeded` | 44 | `StrategyStopped` |
| 23 | `CooldownNotElapsed` | 45 | `EpochNotStarted` |
| 24 | `SlippageExceeded` | 46 | `EpochActive` |
| 25 | `UnauthorizedGuardian` | 47 | `StrategyNotStopped` |
| 26 | `NonceMismatch` | 48 | `RestartTooEarly` |
| 27 | `DeadlineExpired` | 49 | `DepositCapExceeded` |
| 28 | `FloorBreached` | 50 | `NoShares` |
| 29 | `RouterNotAllowed` | 51 | `NoPriceHistory` |
| 30 | `MathOverflow` | 1000 | paused (OZ Pausable) |
| 31 | `AlreadyInitialized` | 1001 | not paused (OZ Pausable) |

### Config (`StrategyConfig`)

The constructor and `set_config` refuse a config outside these limits (32). The limits are constants in `config_bounds.rs`.

| Field | Meaning | Limit |
|---|---|---|
| `max_trade_size` | Largest `amount_in` of one trade | above 0 |
| `cooldown_period` | Seconds between two trades | at most 86,400 |
| `allowed_tokens` | Tokens that the vault can hold and trade | 1 to 4, with the base asset, no duplicate. Each token has the decimals of the base asset and a symbol. A token that the vault holds cannot leave the list (34) |
| `allowed_routers` | Adapters that a trade can use | at most 4 |
| `max_slippage_bps` | Oracle cap of check 13 | at most 500 |
| `safe_asset` | Token that measures the share value and the floor | in `allowed_tokens` (21). No change while an epoch is live (46) |
| `floor_bps` | Floor, as a part of the share value at the epoch start | 1 to 9,500 |
| `lockin_bps` | Step of the ratchet, as a part of the share value at the epoch start | no limit in the code. 0 disables it |
| `restart_delay` | Seconds between a recorded stop and the next `start_epoch` | at most 2,592,000. Fixed at construction (33) |
| `reflector_id` | Price feed contract | |
| `asset_symbols` | Token to feed symbol | one symbol for each allowed token |
| `deviation_bps` | Limit of the deviation check | 100 to 2,000 |
| `staleness` | Oldest accepted price, in seconds | 400 to 3,600 |
| `decimals_offset` | Virtual offset of the share math | at most 6. Fixed at construction (33) |
| `mgmt_fee_bps` | Management fee for each year | at most 500 |
| `perf_fee_bps` | Performance fee | at most 3,000 |
| `entry_fee_bps` | Entry fee | at most 100 |

The deposit cap is not a config field. It is a constructor argument, and the admin changes it with `set_deposit_cap`. Both refuse a negative cap (32).

The config values have no default in the code: each deployment sets its own. The limits of `config_bounds.rs`, the reference rule of `oracle.rs` (the argument 6 of `prices`, at least 3 records, at most 3,600 s) and the storage life values of `storage.rs` are constants of the code. A change of one of them needs a new build.

### Adapters

The vault sends `amount_in` to an allowlisted adapter and calls `swap(token_in, token_out, amount_in, to)`. The adapter swaps and forwards the output to the vault. The vault trusts only the change of its own balance, not the value that the adapter returns.

- **Aquarius adapter.** The constructor stores one pool and its two tokens. It refuses a pool with another number of tokens. `swap` allows one transfer of `amount_in` to the pool and calls the pool with a minimum of 0. Then it forwards the output to the vault and sends back the input that the pool did not take. It returns the output amount.
- **Soroswap adapter.** The constructor stores the router. `swap` allows one transfer of `amount_in` to the pair of the two tokens and calls `swap_exact_tokens_for_tokens` with a minimum of 0. Then it forwards the output and sends back the input that the pair did not take.
- The adapters pass a minimum of 0 because the vault holds the real limits (checks 12 and 13) in the same transaction. A bad price reverts the whole trade.
- Anyone can call `swap` of an adapter. After a swap, the adapter holds none of the input or the output of that swap. A token sent to an adapter outside a swap is not protected.
- The pool code gives two powers to Aquarius: its admin roles can stop the swaps of a pool, and its release owner contract can replace the pool code. The creator of a pool has neither power. If the swaps stop, the vault cannot trade through that adapter until the admin allows another one.

### Build and test

Prerequisites: Rust (pinned in `rust-toolchain.toml`, with the `wasm32v1-none` target) and `stellar-cli`: 25.2.0 or later for the build, 28.1.0 or later for the deploy script and the safeguard checks.

```sh
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked
stellar contract build
cargo llvm-cov --workspace --locked --summary-only \
  --exclude test-router --exclude test-oracle --ignore-filename-regex '(^|/)test[^/]*\.rs$'
```

Result on 2026-12-09: 300 tests pass (236 vault, 34 Aquarius adapter, 28 Soroswap adapter, 2 test oracle), with no warning from clippy or from the build. Line coverage of the source files of the vault and the two adapters, without the test files: 98.28% (1,803 lines, 31 not covered).

### Deploy

`deployment/vault-deploy.sh` deploys the contracts from a local build and then checks the result onchain. Its input is one parameter file. A parameter file holds no secret.

```sh
stellar contract build
DEPLOYER=<identity> deployment/vault-deploy.sh deployment/vault-params.testnet.json
```

| Parameter file | Content |
|---|---|
| `deployment/vault-params.testnet.json` | A vault with the Reflector testnet feed, the Aquarius adapter and the Soroswap adapter. The admin is not the deployer |
| `deployment/vault-params.testnet-staged.json` | A vault for `safeguard-checks/run_scenarios.sh` and `run_stress.sh`: test oracle, test router, a short `restart_delay`. The deployer is the admin (testnet only) |
| `deployment/vault-params.mainnet-proof.json` | A test vault for `safeguard-checks/run_mainnet_proof.sh`: test oracle, test router, a test safe asset, small amounts. The script fills in the addresses. A throwaway account holds each role |
| `deployment/vault-params.mainnet.json` | The mainnet vault at its deployment: Reflector mainnet feed, one Aquarius adapter, the sha256 of each release file. The deployer holds no role. Run it with `WASM_DIR=<folder of the release files>` (see [Mainnet deployment](#mainnet-deployment)) |

The script, in order:

1. It compares the network name of the file with the passphrase of the file and with the passphrase that the RPC server gives. A difference stops the script.
2. It deploys each adapter that the file names, then the test router and the test oracle with their test market and quotes, when the file names them, then the vault.
3. It compares the onchain wasm hash of each contract with the sha256 of the local file.
4. It reads each getter of the vault and the six constructor events (`role_set` for the four roles, `config`, `deposit_cap`), and compares them with the file.
5. It checks that the deployer holds no role. On a network other than testnet, a deployer that is the admin is a FAIL. One exception: a vault that reads the test oracle of the same deployment is a test vault, and its deployer can hold each role.
6. It sends the seed deposit when the file has one.
7. It prints each admin step (`start_epoch`) as commands for the signers: build, simulate, sign, send. The script does not need the admin key. Only when the file makes the deployer the admin (testnet only) does the script send the step itself.

A failed deploy or send stops the script. A failed check does not stop it: the script counts it, skips the seed deposit and the admin steps, and ends with `RESULT: FAIL`. The last line is `RESULT: PASS` or `RESULT: FAIL`. `RECORD_FILE=<path>` writes the ids, the wasm hashes and the transactions to a file. `DEPLOYER=<identity> deployment/vault-deploy.sh --verify <record file>` runs the network check and the checks of steps 3 to 5 again on that deployment. It needs the local build of each contract.

Use `stellar-cli` 28.1.0 or later for the calls (`STELLAR_BIN=<path>`): version 27.0.0 cannot simulate a call that touches an Aquarius testnet pool.

The constructor call without the script:

```sh
stellar contract deploy \
  --wasm target/wasm32v1-none/release/strategy_vault.wasm \
  --source <deployer> --network testnet \
  -- --admin <G...> --asset <base asset contract> --operator <G...> --guardian <G...> \
  --fee_recipient <G...> --name "<name>" --symbol "<symbol>" \
  --config '<StrategyConfig as JSON>' --deposit_cap <base units>
```

The share decimals are not an argument: they are the decimals of the base asset plus `decimals_offset`.

### Mainnet deployment

The vault is on Stellar mainnet since 2026-12-10 (ledger 65,921,949). Its code is the release build of the tag `v1.0.0`.

| Item | Mainnet value |
|---|---|
| Vault | [`CAWBKLJGJ7LHFHV47D2YLFGSSBVNWV73V5Q5A4WMBPLHBAQCNWQK23ML`](https://stellar.expert/explorer/public/contract/CAWBKLJGJ7LHFHV47D2YLFGSSBVNWV73V5Q5A4WMBPLHBAQCNWQK23ML) |
| Aquarius adapter | [`CBENBWPABVW7WKJR4QNIUVRXJ4QUMUUA2XAKDTWWWFLGFFA5WZEK6EJU`](https://stellar.expert/explorer/public/contract/CBENBWPABVW7WKJR4QNIUVRXJ4QUMUUA2XAKDTWWWFLGFFA5WZEK6EJU) |
| Soroswap adapter | [`CC7YTLHVVOETFVDB63FMK5W6BRU3BALPCZRKRCUTLE26GI5KFZOF3JP4`](https://stellar.expert/explorer/public/contract/CC7YTLHVVOETFVDB63FMK5W6BRU3BALPCZRKRCUTLE26GI5KFZOF3JP4) |
| Vault Wasm sha256 | `b8886dec04f24ad0c0ba1a4cf265abdbdd2f6a19f8ebca72aec73d285f59bc3e` ([release](https://github.com/cushyon/Stellar_migration/releases/tag/v1.0.0_strategy-vault_cli28.1.0)) |
| Aquarius adapter Wasm sha256 | `496f77eafaade708c793f0e3ba1bf0c9448c293bec8859e8435bc04ec743eb9c` ([release](https://github.com/cushyon/Stellar_migration/releases/tag/v1.0.0_aquarius-adapter_cli28.1.0)) |
| Soroswap adapter Wasm sha256 | `98e36dbea95fb25e18cdf9466fdce4ff67a0e72d1e1d180603ed5b67dfb8e0b9` ([release](https://github.com/cushyon/Stellar_migration/releases/tag/v1.0.0_soroswap-adapter_cli28.1.0)) |
| Base asset (XLM) | `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA` |
| Safe asset (USDC of Circle) | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| Price feed (Reflector) | `CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN` |
| Aquarius pool (XLM/USDC, concentrated, fee 10 bps) | `CBBMQBNHB2FYVZYV7VNHOJHUMTFJLR4PUMRVQYNW6RHIKZO2NQMIBUCV` |
| Soroswap router | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` |
| Soroswap pair (XLM/USDC) | `CAM7DY53G63XA4AJRS24Z6VFYAFSSF76C3RZ45BE5YU3FQS5255OOABP` |
| Admin (account with three signers, threshold 2) | `GB74BEDPANTWF6PDZYG4J255MZFDMOA3TXH6R6FGJQCMHBZNJQLLMGZN` |
| Operator (keeper) | `GDBYYKWUDSNWGNYGSNR7NKNGFQMC4XDJEDYVSZSFAMLCDNP4EIIUXXSP` |
| Guardian | `GAYSOWGMKJQA3XGELTADMTD3ANYU443QVMTABV2QNNWZFCMHOWGUS6L5` |
| Fee recipient | `GA2LKQIDGTEVPRMDDZQYAMI6ZPNSVWPKV7DQUIKQFJZ6Y4R2UONWHP66` |
| Deposit cap | 100,000 XLM |

The config values of the deployment are in `deployment/vault-params.mainnet.json`. The first epoch started on 2026-12-10 with `start_epoch`, signed by two of the three admin signers (transaction `1f1a0af4ea0bfc12971763207eeef204db948a2ff1114be68caf60aa5badd0db`).

The allowlist of routers holds the Aquarius adapter and the Soroswap adapter. The vault started with the Aquarius adapter only. The admin added the Soroswap adapter on 2026-12-10 with `set_config`, signed by two of the three admin signers (transaction `496aabde3b1b0080155d51e66502fede47976e76c75c697f942f9e1a6aafe628`, ledger 65,926,626). No other config value changed. The keeper trades through the Aquarius adapter. The first two trades ran on 2026-12-10: a sale of 0.3 XLM through the Soroswap adapter (transaction `f8cf979523557bbffa435ef4f3464761798d8cf4a9acde29d427c676637b0f38`, ledger 65,927,494), then a purchase of XLM by the keeper through the Aquarius adapter (transaction `253ab21a3a83d42950247732809e1ddf901c779aa1db3dba346abcd4f1b47a9b`, ledger 65,927,511).

The safeguard proof ran on mainnet on 2026-12-10 (ledgers 65,927,020 to 65,927,180): 66 cases pass, 0 fail. Part 1 is a set of simulations on this vault. Part 2 uses a test vault with the same code hash, `CD3ZIMP4HJKRV74ZLGVXRLEVWXSWW5I3VWTACOULTRO7FDYCPXMNJT6S`. The report is `safeguard-checks/report_mainnet.json` (see [Safeguard checks](#safeguard-checks-safeguard-checks)).

**How the code links to the source.** The workflow `.github/workflows/contract-release-build.yml` runs on a version tag. It runs the contract tests, then it builds each contract with the build workflow of stellar.expert and publishes the Wasm in a GitHub release. The deployment used these release files: the parameter file pins the sha256 of each file, and `deployment/vault-deploy.sh` stops when a file has another hash. To check the onchain code:

```sh
stellar contract fetch --id CAWBKLJGJ7LHFHV47D2YLFGSSBVNWV73V5Q5A4WMBPLHBAQCNWQK23ML \
  --rpc-url https://mainnet.sorobanrpc.com \
  --network-passphrase "Public Global Stellar Network ; September 2015" --out-file vault.wasm
shasum -a 256 vault.wasm
gh release download v1.0.0_strategy-vault_cli28.1.0 -R cushyon/Stellar_migration
shasum -a 256 strategy-vault_v1.0.0.wasm
```

The two hashes are equal.

**A call through the Soroban RPC.** Each entry point of the vault is a normal contract call. A deposit of 1 XLM:

```sh
stellar contract invoke --id CAWBKLJGJ7LHFHV47D2YLFGSSBVNWV73V5Q5A4WMBPLHBAQCNWQK23ML \
  --source <identity> --rpc-url https://mainnet.sorobanrpc.com \
  --network-passphrase "Public Global Stellar Network ; September 2015" \
  -- deposit --from <G...> --assets 10000000 --receiver <G...>
```

**Trust on mainnet.**

- The contracts have had no independent security audit yet. The deposit cap limits the value in the vault.
- The admin is an account with three signers of weight 1 and a threshold of 2, so each admin call needs two signatures. The admin can change the config and the roles, and it can replace the code of the vault. `code_locked()` gives `false`.
- The issuer of USDC can freeze a USDC balance (its account has the flag "revocable"). It cannot take a balance back (no flag "clawback"). Flags read on 2026-12-10.
- Aquarius can stop the swaps of the pool and can replace the pool code (see [Adapters](#adapters)).
- The Soroswap pair is small: about 9,500 XLM on 2026-12-10. Through each adapter, the vault refuses a trade whose output is under the oracle cap (`max_slippage_bps`).
- The price feed is the Reflector contract above. The vault refuses a price that is older than `staleness`. A deposit, an exit and a trade that adds risk also fail when the price deviates more than `deviation_bps` from the recent rounds (see [Oracle](#oracle)).

## How to run the frontend

Prerequisites: Node.js, pnpm

```sh
pnpm install
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000). The root page redirects to the vault page.

`NEXT_PUBLIC_STELLAR_NETWORK` selects the network. Env vars: see `.env.example`. Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`.

The app reads the position, the limits and the vault state from the chain. It reads the history, the charts and the strategy activity from the indexer.

## Indexer (`indexer/`)

One codebase: **Fastify API + embedded `node-cron` cycle + Prisma + Postgres**. It indexes the events of the vault, serves the metrics to the app, and runs the keeper.

- **Network and settings.** `STELLAR_NETWORK` selects `testnet` or `mainnet`. On mainnet each risk parameter, each threshold and each address setting needs an explicit value, and the service refuses to start with one message that lists each problem. `SERVICE_MODE` is `all` (one service), `api` (the API only, and it refuses to start with a signing key) or `worker` (the cycle and the keeper. It serves only `/live` and `/health`).
- **Cycle.** One cycle runs its steps in a fixed order: the lease and the network preflight, then the vault state and the keeper, then the event ingest, the prices and the watch steps. A failure of the lease or of the preflight stops the cycle. A failure of another step does not stop the next step. Each result is stored (`cycle_step`). A database lease makes sure that only one instance runs the cycle. `GET /live` answers while the process runs. `GET /health` answers 503 when the data is stale.
- **Ingest.** Each cycle reads the events of the vault with `getEvents` and stores each event with its transaction hash in one database transaction. The cursor never passes an event that is not stored. A gap raises an alert. `user_position` follows the share events, and a check compares it with the onchain `balance` and `total_supply`.
- **Snapshots and metrics.** Each cycle reads the NAV, the supply and the balances: TVL, allocation, share price history and APY.
- **Risk snapshot.** Each cycle stores the share value against the floor, the epoch, the stop, the oracle state and the pause, also when the keeper is off.
- **API.** `GET /vaults/:id/stats`, `/vaults/:id/history?range=`, `/vaults/:id/risk`, `/vaults/:id/strategy-runs`, `/vaults/:id/strategy-events`, `/vaults/:id/governance-events`, `/vaults/:id/referral-log`, `/users/:address/positions`, `/users/:address/vaults/:id/history`, `/prices/:symbol`, `/meta`, and the referral routes below. Each route has an input schema and one error format. With the rate limit values set (`API_RATE_LIMIT_MAX`, `API_WRITE_RATE_LIMIT_MAX`, `API_RATE_LIMIT_WINDOW_SECONDS`; required on mainnet), each route except `/live` and `/health` also has a rate limit.
- **Event routes.** `strategy-events` lists the onchain `strategy` events. `governance-events` lists the admin events: config, roles, admin proposal, epoch, deposit cap, upgrade, code lock, pause. Each row has its transaction hash.
- **Alerts** (`alerts.ts`: Telegram or webhook): floor reached, low cushion, oracle, pause, epoch not started, no shares, engine down, engine answer refused, trade not confirmed, cycle failing, failed network preflight, ingest gap, position drift, low operator balance, low TTL, and a change of the code of the vault, of the keeper adapter or of its pool.
- **Chain watch and TTL keep-alive.** `chainWatch.ts` reads the operator balance, and the life and the code hash of the vault, of the keeper adapter (`KEEPER_ROUTER_ID`) and of its pool. `ttlKeepAlive.ts` extends the instance and the code of the vault, with the operator key, when their life is under `TTL_EXTEND_BELOW_LEDGERS`.

### Keeper

The keeper (`keeper.ts`, off by default) signs with the operator key. The vault checks each trade again onchain: the keeper only proposes.

- Once in each cycle, it reads the vault, asks the strategy engine for the target allocation, and sends one `execute_strategy` when the allocation is away from the target. When that trade fails onchain, it tries one more time in the same cycle.
- After the stop, it sells the risky balance into the safe asset in steps of `max_trade_size`, with no engine call. It never buys the risky asset then. When the stop is not recorded yet, it calls `record_stop`.
- When the strict price view fails with 41 or 51, it uses `de_risk_state` and sends only trades into the safe asset.
- For a trade into the safe asset, the minimum output comes from a simulation of the trade minus `KEEPER_SLIPPAGE_BPS`. It is never under the oracle cap of the vault.
- It writes each trade to the database before the send (`strategy_run`), with the hash and the validity time. While a sent trade can still reach a ledger, the keeper sends no other trade. A send that the network did not take is not a trade.
- `KEEPER_DRY_RUN=true` runs each step except the send.
- Each decision is served at `/vaults/:id/strategy-runs`.

### Referral

The referral needs no contract change. A Soroban transaction cannot carry a memo, so the code cannot ride on the deposit.

- The referred wallet signs a plain message (SEP-53) that names the code, the wallet, the vault, the network and the app domain. The indexer verifies the signature and keeps it with the binding, so anyone can repeat the check. On testnet, the indexer also accepts the claim text of the earlier version.
- The first deposit of that wallet is linked to the binding by its transaction hash. One code for each wallet. A wallet that already holds shares cannot be referred, and the first binding stays.
- The vault pays its fees as new shares for the fee recipient (`fees` event). On each `fees` event, the indexer credits the referrer with `REFERRAL_REFERRER_SHARE_BPS` of the part of the performance fee that comes from the referred wallet, in vault shares.
- The treasury pays the rewards with `indexer/src/scripts/referral-payout.ts`. The script writes a batch row with the transaction hash before it sends, and it never sends a batch twice.
- `GET /vaults/:id/referral-log` is the public log. `indexer/src/scripts/referral-proof-check.ts` repeats each check from public data.
- Routes: `/referrals/message`, `POST /referrals/claim`, `/referrals/code-message`, `POST /referrals/code`, `/referrals/code/:address`, `/referrals/:code`, `/users/:address/referrals`.

### Testnet market maker

`poolAlign.ts` (`TESTNET_POOL_ALIGN=true`) is a testnet-only step that keeps the Soroswap pair of the two vault tokens at the oracle price. On mainnet, arbitrage traders do this. Testnet has none: its pools drift away from the feed, and the vault then refuses each trade with error 43, correctly. The step refuses to run under a network passphrase other than the testnet one. On mainnet the service refuses to start with `TESTNET_POOL_ALIGN=true`.

### Run

```sh
cd indexer
cp .env.example .env          # set DATABASE_URL + VAULT_CONTRACT_ID
pnpm install
pnpm migrate:dev              # create tables
pnpm dev                      # Fastify on :8080, one cycle every CRON_INTERVAL_SECONDS
pnpm check                    # typecheck + tests
```

Set `NEXT_PUBLIC_INDEXER_URL` for the frontend (testnet default `http://localhost:8080`. Mainnet has no default). Env vars: see `indexer/.env.example`.

## Strategy engine (`cppi-engine/`)

A FastAPI service that computes the target allocation. It holds no keys and moves no funds: the keeper sends the vault state, and the engine answers with percentages and a limit order price. The vault enforces its own rules onchain whatever the engine returns.

**CPPI with ratchet steps.** The risky exposure is `multiplier x cushion`, where the cushion is the value above the floor. Each gain of `profit_lockin x initial capital` raises the floor by one step, and the floor never comes down.

- `POST /strategy/stellar` - body: `price_risky`, `price_safe`, `nav`, `max_nav`, `risky_amount`, `safe_amount`, `initial_capital`. It returns the target percentages, the limit order price, and the values the caller must store (`newMaxNav`, `floorValue`, `ratchetSteps`).
- The four risk parameters come only from the environment. The service refuses to start without them, so a deployment always states them.
- With `ENGINE_AUTH_TOKEN` set (32 characters or more), each route except `/` and `/health` needs this bearer token. With `STELLAR_NETWORK=mainnet`, the engine does not start without it.

```sh
cd cppi-engine
poetry install
cp .env.example .env          # set the four CPPI_* values
poetry run pytest
poetry run uvicorn main:app
```

**Backtest (`cppi-engine/backtest/`).** `fetch_prices.py` downloads XLM/USDT 15-minute candles from Binance (default period 2023-09-01 to 2026-09-01), and `run_backtest.py` runs the strategy at each of the 24 rebalance hours over a parameter grid, for a safe leg at 0% and at 6%. It writes a PDF per case, a CSV of every parameter set, and a JSON summary under `backtest/results/`. The tests check that the vectorized backtest gives the same result as the engine that ships.

```sh
poetry install --with backtest
poetry run python backtest/run_backtest.py
```

## Safeguard checks (`safeguard-checks/`)

Scripts that check the onchain safeguards on a deployed vault. Each case has one expected result:

- A refusal is a simulation that must fail with its exact error code.
- An accepted call is a transaction that the network must report as `SUCCESS`.
- A refusal for a missing right must fail on the signature of the caller, and the simulation of the same call must pass with the signature of the right role.

Any other result is a fail, also a network fault and a read that gives no value. Each script writes a JSON report, and its exit code is not 0 when a case fails.

| Script | Vault | Cases | Report of the testnet run on 2026-12-09 |
|---|---|---|---|
| `run_checks.sh` | Any v4 vault. It sends nothing and needs no key of a role | Operator, nonce, deadline, allowlists, trade size, guardian right, deposit cap, and the admin rights on `upgrade`, `lock_code`, `set_config`, `set_deposit_cap`, `propose_admin`, `set_operator` | `report_live.json`: 16 pass, 0 fail |
| `run_scenarios.sh` | A test vault with `test-oracle` and `test-router` | Minimum output, oracle cap, cooldown, config limits, two-step admin, entry fee, deposit cap, pause, `redeem_in_kind`, deviation on each leg, missing history, stale quote, floor, stop, latch, restart delay, ratchet, upgrade, code lock | `report_testvault.json`: 106 pass, 0 fail |
| `run_aquarius.sh` | A vault with the Aquarius adapter | One real trade in each direction: the balances, the event, the pool reserves, the adapter balance, and the resources of the call next to the network limits | `report_aquarius.json`: 22 pass, 0 fail |
| `run_soroswap.sh` | A vault with the Soroswap adapter | One trade that the oracle cap must refuse, and one real trade in each direction | `report_soroswap.json`: 21 pass, 0 fail |
| `run_stress.sh` | A test vault with `test-oracle` and `test-router`, the keeper of `indexer/` and the strategy engine | A staged market with the real keeper: a fall of 30%, a deviating quote, a pause with a crash under the floor, a stale quote, and the sale of all the XLM after the stop | `report_stress.json`: 27 pass, 0 fail |
| `run_mainnet_proof.sh` | Part 1: a product vault, by simulation only. Part 2: a test vault that the script deploys with the code of the product vault | Part 1: allowlists, trade size, minimum output through the real pool, deposit cap, and the admin rights on `upgrade`, `lock_code`, `set_config`, `set_deposit_cap`. Part 2: minimum output, oracle cap, deviation on each leg, stale quote, floor, stop, latch, restart delay, exit in two assets, then the full exit and the merge of the throwaway account | `report_testnet.json`: 66 pass, 0 fail. `report_mainnet.json` (mainnet, 2026-12-10): 66 pass, 0 fail |

`stellar_calls.sh` holds the shared functions of the scripts. Each script lists its variables at its top. Example:

```sh
export NETWORK=testnet RPC_URL=https://soroban-testnet.stellar.org
VAULT=<vault id> OUTSIDER_ID=<identity with no role> \
  OTHER_TOKEN=<token not in the allowlist> OTHER_ROUTER=<contract not in the allowlist> \
  safeguard-checks/run_checks.sh
```

`run_scenarios.sh` changes the config, the roles, the pause state and the code lock of its vault. It refuses to run unless the oracle of the vault is `TEST_ORACLE`, `TEST_ROUTER` is an allowed router, and `SAFE` is the safe asset.

`run_stress.sh` changes the config, the quotes, the pause state and the epoch of its vault, under the same three conditions. Each keeper cycle is one run of `indexer/src/scripts/keeper-once.ts`, which signs and sends its own transactions. The script needs a migrated database of the indexer, and it deletes the keeper state row of its vault in that database. At its end, also after an error, it puts back the stored config, the quotes and the pause state.

`run_mainnet_proof.sh` is the proof for a network with real funds, at small amounts. Part 1 sends nothing. For part 2, the script deploys a test vault from the code that it fetches from the product vault, and it stops when the two wasm hashes differ. It needs a throwaway account with 50 XLM that holds no role in the product vault. At its end, also after an error, it exits the test vault, takes the XLM out of the test router and merges the account into `--return-to`. The test router and the test oracle have no access control: during the run, another account can move the funds of the test vault. Keep the amounts of the parameter file small.

```sh
safeguard-checks/run_mainnet_proof.sh --id <throwaway identity> --rpc-url <RPC URL> \
  --product-vault <vault id> --return-to <account that gets the XLM back>
```

## Tech stack

| Layer     | Technology                                |
| --------- | ----------------------------------------- |
| Framework | Next.js 15                                |
| Language  | TypeScript / Rust / Python                |
| Wallet    | Stellar Wallets Kit                       |
| Styling   | Tailwind CSS 3                            |
| State     | Zustand 5 + Immer                         |
| UI        | Radix UI                                  |
| Contract  | Soroban SDK 28.0.0 + OZ Pausable          |
| Strategy  | Python 3.13 + FastAPI (CPPI engine)       |
| Indexer   | Fastify + Prisma + Postgres + node-cron   |
| Standards | SEP-41 (token), SEP-56 (vault interface, with the listed differences), SEP-40 (oracle), SEP-53 (signed messages) |
