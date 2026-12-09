import {
  rpc,
  Contract,
  Account,
  Address,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "./config.js";
import type { EventSource } from "./ingest.js";
import type { ShareReads } from "./positionReconcile.js";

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

/// Error code of a contract revert, for example `Error(Contract, #26)` -> 26.
export function contractErrorCode(message: string): number | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  return match ? Number(match[1]) : null;
}

/// A contract call that did not go through. `submitted` says whether the
/// transaction reached the network: after that point the trade may be onchain,
/// so a caller must never report it as rejected.
export class ContractCallError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly submitted: boolean,
    readonly hash?: string
  ) {
    super(message);
    this.name = "ContractCallError";
  }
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
