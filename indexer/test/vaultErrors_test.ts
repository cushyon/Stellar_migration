// The error table of the service against the enum of the contract.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PAUSABLE_CODES,
  VAULT_ERRORS,
  contractErrorCode,
  describeVaultError,
  isPriceCheckCode,
} from "../src/vaultErrors.js";

// The repo holds the contract next to the indexer.
const ERRORS_RS = fileURLToPath(new URL("../../contracts/strategy-vault/src/errors.rs", import.meta.url));

/// The `Name = code,` lines of `pub enum VaultError`.
function enumOfErrorsRs(source: string): Map<number, string> {
  const body = /pub enum VaultError\s*\{([\s\S]*?)\n\}/.exec(source);
  assert.ok(body, "errors.rs has no `pub enum VaultError`");
  const found = new Map<number, string>();
  for (const line of body[1].split("\n")) {
    const match = /^\s*([A-Za-z][A-Za-z0-9]*)\s*=\s*(\d+)\s*,?\s*$/.exec(line);
    if (!match) continue;
    const code = Number(match[2]);
    assert.ok(!found.has(code), `errors.rs repeats the code ${code}`);
    found.set(code, match[1]);
  }
  return found;
}

describe("VAULT_ERRORS", () => {
  test("equals the enum of errors.rs, plus the two pausable codes", () => {
    const contract = enumOfErrorsRs(readFileSync(ERRORS_RS, "utf8"));
    assert.ok(contract.size >= 30, `only ${contract.size} codes found in errors.rs`);
    const table = new Map(Object.entries(VAULT_ERRORS).map(([code, name]) => [Number(code), name]));
    for (const code of PAUSABLE_CODES) {
      assert.ok(!contract.has(code), `errors.rs now has the pausable code ${code}`);
      table.delete(code);
    }
    assert.deepEqual([...table.entries()].sort((a, b) => a[0] - b[0]), [...contract.entries()].sort((a, b) => a[0] - b[0]));
  });

  test("the pausable codes of OpenZeppelin stellar-contract-utils 0.8.0", () => {
    assert.equal(VAULT_ERRORS[1000], "EnforcedPause");
    assert.equal(VAULT_ERRORS[1001], "ExpectedPause");
  });

  test("the parser finds a new code, so a code missing from the table fails the test above", () => {
    const source = "pub enum VaultError {\n    InvalidDepositAmount = 10,\n    NewCode = 52,\n}\n";
    assert.deepEqual([...enumOfErrorsRs(source).entries()], [
      [10, "InvalidDepositAmount"],
      [52, "NewCode"],
    ]);
  });
});

describe("contractErrorCode and describeVaultError", () => {
  test("the code of a simulation error", () => {
    assert.equal(contractErrorCode("HostError: Error(Contract, #41)\n\nEvent log ..."), 41);
    assert.equal(contractErrorCode("HostError: Error(WasmVm, MissingValue)"), null);
  });

  test("name and code, or the code alone", () => {
    assert.equal(describeVaultError(41), "OracleDeviation (41)");
    assert.equal(describeVaultError(1000), "EnforcedPause (1000)");
    assert.equal(describeVaultError(99), "error 99");
    assert.equal(describeVaultError(null), "no error code");
  });

  test("41 and 51 are the codes of a refused price check", () => {
    assert.equal(isPriceCheckCode(41), true);
    assert.equal(isPriceCheckCode(51), true);
    assert.equal(isPriceCheckCode(40), false);
    assert.equal(isPriceCheckCode(null), false);
  });
});
