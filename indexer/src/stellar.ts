import {
  rpc,
  Contract,
  Account,
  Address,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  Operation,
  SorobanDataBuilder,
  StrKey,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "./config.js";
import { codeKey, executableOf, instanceKey, type ContractState, type WatchReads } from "./chainWatch.js";
import type { EventSource } from "./ingest.js";
import type { ShareReads } from "./positionReconcile.js";
import type { KeepAliveReads, KeepAliveSender } from "./ttlKeepAlive.js";
import { ContractCallError, contractErrorCode } from "./vaultErrors.js";
import type { VaultReads } from "./vaultRead.js";
import { signAtSend, type PreparedCall } from "./keeperCycle.js";
import type { TxResult } from "./ttlKeepAlive.js";

export { ContractCallError } from "./vaultErrors.js";

export const server = new rpc.Server(config.rpcUrl, {
  allowHttp: config.rpcUrl.startsWith("http://"),
  timeout: config.rpcTimeoutMs,
});

// Ephemeral source account used only to *simulate* read-only calls.
const simSource = Keypair.random().publicKey();

export async function latestLedger(): Promise<number> {
  return (await server.getLatestLedger()).sequence;
}

/// Simulate a read-only contract method and return its native return value.
export async function readContract(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<unknown> {
  return (await readContractAt(contractId, method, args)).value;
}

/// The same read, with the ledger that the RPC server used for the simulation.
export async function readContractAt(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = []
): Promise<{ value: unknown; ledger: number }> {
  const contract = new Contract(contractId);
  const account = new Account(simSource, "0");
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulate ${method} failed: ${sim.error}`);
  }
  const retval = sim.result?.retval;
  return { value: retval ? scValToNative(retval) : null, ledger: sim.latestLedger };
}

/// Run `reads` between two reads of the share supply, and accept the result
/// only when the supply did not move in between. Each RPC read sees its own
/// ledger: a deposit that lands between the NAV read and the supply read gives
/// two numbers that do not belong together, and a share price that is false by
/// the size of the deposit. Three tries, then the caller skips this cycle.
export async function readWithSupply<T>(
  vault: string,
  reads: () => Promise<T>,
  tries = 3
): Promise<{ supply: bigint; value: T }> {
  for (let attempt = 1; ; attempt++) {
    const before = BigInt((await readContract(vault, "total_supply")) as bigint);
    const value = await reads();
    const after = BigInt((await readContract(vault, "total_supply")) as bigint);
    if (before === after) return { supply: before, value };
    if (attempt >= tries) throw new Error("the share supply moved during the reads");
  }
}

export function addressArg(addr: string): xdr.ScVal {
  return new Address(addr).toScVal();
}

/// The vault reads of the risk snapshot, on the RPC server of the service.
export const vaultReads: VaultReads = {
  read: (contractId, method, args) => readContract(contractId, method, args),
  withSupply: (vault, reads) => readWithSupply(vault, reads),
};

/// The event reads of the ingest for one contract, on the RPC server of the service.
export function eventSource(contractId: string): EventSource {
  const filters = [{ type: "contract" as const, contractIds: [contractId] }];
  return {
    latestLedger,
    oldestLedger: async () => {
      const oldest = (await server.getHealth()).oldestLedger;
      return Number.isInteger(oldest) && oldest > 0 ? oldest : null;
    },
    getEvents: (request) => server.getEvents({ ...request, filters }),
  };
}

/// The share reads of the reconcile, each with the ledger of its simulation.
export const shareReads: ShareReads = {
  totalSupply: async (vault) => {
    const read = await readContractAt(vault, "total_supply");
    return { value: BigInt(read.value as bigint), ledger: read.ledger };
  },
  balance: async (vault, address) => {
    const read = await readContractAt(vault, "balance", [addressArg(address)]);
    return { value: BigInt(read.value as bigint), ledger: read.ledger };
  },
};

/// Reflector `Asset::Other(Symbol)` = Vec[Symbol("Other"), Symbol(sym)].
function reflectorAssetOther(sym: string): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(sym)]);
}

/// Real recent price history for `symbol` from the Reflector CEX/DEX feed
/// (USD, 14 dp). Returns oldest→newest `[{ ts (unix s), price (USD) }]`.
export async function reflectorPrices(
  reflectorId: string,
  symbol: string,
  records: number
): Promise<{ ts: number; price: number }[]> {
  const raw = (await readContract(reflectorId, "prices", [
    reflectorAssetOther(symbol),
    xdr.ScVal.scvU32(records),
  ])) as { price: bigint; timestamp: bigint }[] | null;
  if (!raw || !Array.isArray(raw)) return [];
  return raw
    .map((p) => ({ ts: Number(p.timestamp), price: Number(p.price) / 1e14 }))
    .sort((a, b) => a.ts - b.ts);
}

/// Sign and send a contract call, then wait for the result. The source account
/// signs, so a `require_auth` on that address needs no extra signature.
///
/// A transaction that the network refuses after a passing simulation changed
/// nothing. The usual cause is a Reflector round published between the
/// simulation and the send: the oracle entries move and the footprint no longer
/// names them. One fresh simulation and send is enough, so it is tried once.
export async function invokeContract(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  secret: string
): Promise<{ hash: string }> {
  try {
    return await invokeOnce(contractId, method, args, secret);
  } catch (e) {
    const error = e as ContractCallError;
    if (error.message !== REFUSED_AFTER_SIMULATION) throw e;
    return invokeOnce(contractId, method, args, secret);
  }
}

const REFUSED_AFTER_SIMULATION = "the network refused the signed transaction";

async function invokeOnce(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  secret: string
): Promise<{ hash: string }> {
  const keypair = Keypair.fromSecret(secret);
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: config.keeper.feeStroops,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(config.keeper.deadlineSeconds)
    .build();

  // Before this point nothing reaches the network, so a failure here is a
  // rejection: the vault refused the call.
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const message = `simulate ${method} failed: ${sim.error}`;
    throw new ContractCallError(message, contractErrorCode(sim.error), false);
  }

  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair);

  // A send with no answer can still reach the network, so it is not a rejection.
  let sent: Awaited<ReturnType<typeof server.sendTransaction>>;
  try {
    sent = await server.sendTransaction(prepared);
  } catch (e) {
    throw new ContractCallError(
      `sent, but the RPC gave no answer: ${(e as Error).message}`,
      null,
      true,
      Buffer.from(prepared.hash()).toString("hex")
    );
  }
  if (sent.status === "ERROR") {
    throw new ContractCallError(`send ${method} failed`, null, false, sent.hash);
  }
  // The server did not take the transaction. It can never reach a ledger from this send.
  if (sent.status === "TRY_AGAIN_LATER") {
    throw new ContractCallError(`send ${method}: the RPC server asked to try again later`, null, false, sent.hash);
  }

  // From here the transaction is on the network. Any later error is about
  // reading the result, not about the trade.
  const deadline = Date.now() + config.keeper.confirmTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const got = await server.getTransaction(sent.hash);
      if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash };
      if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
        // Definitive and without effect: the ledger holds the refusal.
        throw new ContractCallError(REFUSED_AFTER_SIMULATION, null, false, sent.hash);
      }
    } catch (e) {
      if (e instanceof ContractCallError) throw e;
      throw new ContractCallError(
        `sent, but the result could not be read: ${(e as Error).message}`,
        null,
        true,
        sent.hash
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ContractCallError("sent, but not confirmed in time", null, true, sent.hash);
}

const keyText = (key: xdr.LedgerKey) => key.toXDR("base64");

/// The instance and code entries of the contracts, with their live-until ledgers and wasm hashes.
async function contractStates(ids: string[]): Promise<{ latestLedger: number; states: Map<string, ContractState> }> {
  const instances = await server.getLedgerEntries(...ids.map(instanceKey));
  const found = new Map(instances.entries.map((entry) => [keyText(entry.key), entry]));
  const states = new Map<string, ContractState>();
  for (const id of ids) {
    const entry = found.get(keyText(instanceKey(id)));
    const executable = entry ? executableOf(entry.val) : null;
    const state: ContractState = { instanceLiveUntil: entry?.liveUntilLedgerSeq ?? null, wasmHash: null, codeLiveUntil: null };
    if (executable && "hash" in executable) state.wasmHash = executable.hash;
    if (executable && "ref" in executable) {
      state.wasmHash = Buffer.from(await server.getExternalRefWasmHash(executable.ref)).toString("hex");
      state.codeRef = executable.label;
    }
    states.set(id, state);
  }
  const hashes = [...new Set([...states.values()].map((state) => state.wasmHash).filter((h): h is string => h !== null))];
  let latestLedger = instances.latestLedger;
  if (hashes.length > 0) {
    const codes = await server.getLedgerEntries(...hashes.map(codeKey));
    const live = new Map(codes.entries.map((entry) => [keyText(entry.key), entry.liveUntilLedgerSeq ?? null]));
    for (const state of states.values()) {
      if (state.wasmHash) state.codeLiveUntil = live.get(keyText(codeKey(state.wasmHash))) ?? null;
    }
    latestLedger = Math.max(latestLedger, codes.latestLedger);
  }
  return { latestLedger, states };
}

/// The reads of the chain watch, on the RPC server of the service.
export const watchReads: WatchReads = {
  async accountBalance(address) {
    try {
      return (await server.getAccountEntry(address)).balance;
    } catch (e) {
      if (/not found/i.test((e as Error).message)) return null;
      throw e;
    }
  },
  contracts: contractStates,
  async adapterPool(adapter) {
    try {
      return String(await readContract(adapter, "pool"));
    } catch (e) {
      // A contract with no `pool` read (the Soroswap router of testnet) has no pool to watch.
      if (/simulate pool failed/.test((e as Error).message)) return null;
      throw e;
    }
  },
};

/// The result of a sent transaction, by its hash.
export async function transactionResult(hash: string): Promise<TxResult> {
  const got = await server.getTransaction(hash);
  if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return { status: "success", ledger: got.ledger };
  if (got.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "failed", ledger: got.ledger };
  return { status: "not_found", latestCloseTime: Number(got.latestLedgerCloseTime), oldestLedger: got.oldestLedger };
}

/// The contract events of a simulation, in native values. Only the events of calls that passed.
export function contractEventsOf(events: xdr.DiagnosticEvent[]): PreparedCall["events"] {
  return events
    .filter((d) => d.inSuccessfulContractCall && d.event.type.name === "contract" && d.event.contractId)
    .map((d) => ({
      contractId: StrKey.encodeContract(Buffer.from(d.event.contractId!.value)),
      topics: d.event.body.v0.topics.map((t) => scValToNative(t)),
      data: scValToNative(d.event.body.v0.data),
    }));
}

/// Build and simulate one contract call, and send nothing. It signs only in `send()`. The fee is the
/// inclusion fee (KEEPER_FEE_STROOPS) plus the resource fee of the simulation, with
/// no cap: a trade into the safe asset must not stop on a fee limit. The alert
/// operator_balance_low protects the balance of the operator.
/// A simulation error is a ContractCallError with `submitted` false.
export async function prepareContractCall(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  secret: string
): Promise<PreparedCall> {
  const keypair = Keypair.fromSecret(secret);
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, { fee: config.keeper.feeStroops, networkPassphrase: config.networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(config.keeper.deadlineSeconds)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new ContractCallError(`simulate ${method} failed: ${sim.error}`, contractErrorCode(sim.error), false);
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  const validUntil = Number(prepared.timeBounds?.maxTime ?? 0);
  if (!validUntil) throw new ContractCallError(`${method}: the transaction has no end time`, null, false);
  const events = contractEventsOf(sim.events ?? []);
  return {
    method,
    hash: Buffer.from(prepared.hash()).toString("hex"),
    validUntil,
    startLedger: sim.latestLedger,
    fee: BigInt(prepared.fee),
    result: sim.result ? scValToNative(sim.result.retval) : null,
    events,
    send: signAtSend(prepared, keypair, async (tx) => (await server.sendTransaction(tx)).status),
  };
}

/// The reads of the TTL keep-alive.
export const keepAliveReads: KeepAliveReads = {
  async vaultTtl(vault) {
    const { latestLedger, states } = await contractStates([vault]);
    const state = states.get(vault)!;
    return { latestLedger, ...state };
  },
  result: transactionResult,
  async maxEntryTtl() {
    const key = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({ configSettingId: xdr.ConfigSettingId.configSettingStateArchival })
    );
    const [entry] = (await server.getLedgerEntries(key)).entries;
    const data = entry?.val;
    if (data?.type !== "configSetting" || data.configSetting.type !== "configSettingStateArchival") {
      throw new Error("the RPC server gave no state archival settings");
    }
    return data.configSetting.stateArchivalSettings.maxEntryTtl;
  },
};

/// The sender of the TTL keep-alive: one ExtendFootprintTTL with the instance and the code entry of
/// the vault in the read-only footprint, signed by the operator. It needs no contract authorization.
/// The inclusion fee is KEEPER_FEE_STROOPS and the life is KEEPER_DEADLINE_SECONDS, as a keeper trade.
export function ttlExtender(secret: string): KeepAliveSender {
  return {
    async prepare(vault, wasmHash, extendTo) {
      const keypair = Keypair.fromSecret(secret);
      const account = await server.getAccount(keypair.publicKey());
      const data = new SorobanDataBuilder().setReadOnly([instanceKey(vault), codeKey(wasmHash)]).build();
      const tx = new TransactionBuilder(account, { fee: config.keeper.feeStroops, networkPassphrase: config.networkPassphrase })
        .setSorobanData(data)
        .addOperation(Operation.extendFootprintTtl({ extendTo }))
        .setTimeout(config.keeper.deadlineSeconds)
        .build();
      const prepared = await server.prepareTransaction(tx);
      const maxTime = Number(prepared.timeBounds?.maxTime ?? 0);
      if (!maxTime) throw new Error("the extension has no end time");
      prepared.sign(keypair);
      return {
        hash: Buffer.from(prepared.hash()).toString("hex"),
        validUntil: maxTime,
        fee: BigInt(prepared.fee),
        send: async () => ({ status: (await server.sendTransaction(prepared)).status }),
      };
    },
  };
}
