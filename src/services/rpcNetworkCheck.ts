import { rpc } from "@stellar/stellar-sdk";
import { getNetworkConfig } from "@/config/networkConfig";
import { rpcPassphraseProblem } from "@/config/networkConfigCheck";

let check: Promise<string | null> | undefined;
let problem: string | null = null;

/** Reads the passphrase of the RPC one time. A call that fails gives no problem. */
export function checkRpcNetwork(): Promise<string | null> {
  if (!check) {
    const { rpcUrl, networkPassphrase } = getNetworkConfig();
    check = Promise.resolve()
      .then(() => new rpc.Server(rpcUrl).getNetwork())
      .then(
        (answer) => {
          problem = rpcPassphraseProblem(networkPassphrase, answer.passphrase);
          return problem;
        },
        () => null
      );
  }
  return check;
}

/** The problem that the check found. It does not wait for the RPC. */
export function rpcNetworkProblem(): string | null {
  return problem;
}
