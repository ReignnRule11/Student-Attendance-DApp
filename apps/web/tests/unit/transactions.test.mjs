import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatUserError } from "../../src/lib/contract/transactions.ts";

describe("formatUserError", () => {
  it("turns raw Phantom/viem -32603 error dumps into a clean user message", () => {
    const rawDump = new Error(
      'The contract function "authorizeInstructor" reverted with the following reason: Unexpected error | Request Arguments: chain: Sepolia (id: 11155111) Details: Unexpected error Version: viem@2.58.0 | cause: code=-32603 | An internal error was received.',
    );
    const msg = formatUserError(rawDump);
    assert.equal(
      msg,
      "Your wallet couldn't submit this transaction. Check that you're on Sepolia, have enough Sepolia ETH for gas, and try again.",
    );
    assert.ok(!msg.includes("viem@"));
    assert.ok(!msg.includes("Request Arguments"));
  });

  it("maps contract custom errors to plain English", () => {
    assert.match(
      formatUserError(new Error("reverted with custom error 'AlreadyAttended()'")),
      /already recorded attendance/i,
    );
    assert.match(
      formatUserError(new Error("reverted with custom error 'Unauthorized()'")),
      /not authorized/i,
    );
    assert.match(
      formatUserError(new Error("StudentNotRegistered()")),
      /not registered as a student/i,
    );
  });

  it("maps wallet rejection and insufficient funds cleanly", () => {
    assert.equal(
      formatUserError(new Error("User rejected the request.")),
      "Request was cancelled in your wallet.",
    );
    assert.equal(
      formatUserError(new Error("insufficient funds for intrinsic transaction cost")),
      "Insufficient Sepolia ETH for gas. Add test ETH to your wallet and try again.",
    );
  });

  it("preserves clean app-level validation messages", () => {
    assert.equal(
      formatUserError(new Error("This QR belongs to a different contract address.")),
      "This QR belongs to a different contract address.",
    );
  });
});
