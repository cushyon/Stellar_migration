import { scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";

/** The error that stopped a contract call, with the contract that raised it. */
export type RaisedError =
  | { kind: "contract"; contractId: string | null; code: number }
  | { kind: "host"; type: string; code: string };

type EventError = { contractId: string | null; error: xdr.ScError };

function eventError(diagnostic: xdr.DiagnosticEvent): EventError | null {
  try {
    const { contractId, body } = diagnostic.event;
    const [first, second] = body.v0.topics;
    if (first?.type !== "scvSymbol" || scValToNative(first) !== "error") return null;
    if (second?.type !== "scvError") return null;
    return {
      contractId: contractId ? StrKey.encodeContract(contractId.value) : null,
      error: second.error,
    };
  } catch {
    return null;
  }
}

function eventErrors(events: readonly xdr.DiagnosticEvent[] | undefined): EventError[] {
  return (events ?? []).map(eventError).filter((found): found is EventError => found !== null);
}

// "sceWasmVm" and "scecMissingValue" become "WasmVm" and "MissingValue", as in the RPC text.
function hostName(name: string, prefix: string): string {
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function fromEvents(errors: EventError[]): RaisedError | null {
  const last = errors[errors.length - 1];
  if (!last) return null;
  if (last.error.type !== "sceContract") {
    return {
      kind: "host",
      type: hostName(last.error.type, "sce"),
      code: hostName(last.error.code.name, "scec"),
    };
  }
  return { kind: "contract", contractId: raiser(errors, last.error.contractCode), code: last.error.contractCode };
}

// A caller passes the code of the contract that it called. The first event with the code is the source.
function raiser(errors: EventError[], code: number): string | null {
  const first = errors.find((e) => e.error.type === "sceContract" && e.error.contractCode === code);
  return first ? first.contractId : null;
}

/** Reads "Error(Contract, #12)" or "Error(WasmVm, MissingValue)". The text does not name the contract. */
export function raisedErrorFromText(text: string): RaisedError | null {
  const contract = /Error\(Contract, #(\d+)\)/.exec(text);
  if (contract) return { kind: "contract", contractId: null, code: Number(contract[1]) };
  const host = /Error\((\w+), (\w+)\)/.exec(text);
  return host ? { kind: "host", type: host[1], code: host[2] } : null;
}

/**
 * The final error of a failed simulation or of a failed transaction.
 * The error text gives the final code when it is there. If not, the last error event gives it.
 */
export function raisedError(failure: {
  error?: string;
  events?: readonly xdr.DiagnosticEvent[];
}): RaisedError | null {
  const errors = eventErrors(failure.events);
  const stated = failure.error ? raisedErrorFromText(failure.error) : null;
  if (!stated) return fromEvents(errors);
  if (stated.kind !== "contract") return stated;
  return { ...stated, contractId: raiser(errors, stated.code) };
}

// The host raises Error(Storage, ExceededLimit) only when a call reads data that its simulation
// did not list. The usual cause: the state changed after the simulation, e.g. a new oracle price.
export function isOutsideFootprint(error: RaisedError | null): boolean {
  return error?.kind === "host" && error.type === "Storage" && error.code === "ExceededLimit";
}

/** True when the contract has no function with the name of the call. */
export function isMissingFunction(error: RaisedError | null): boolean {
  return error?.kind === "host" && error.type === "WasmVm" && error.code === "MissingValue";
}
