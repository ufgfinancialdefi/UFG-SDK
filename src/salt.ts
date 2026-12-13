import { type Address, type Hex, bytesToHex, decodeFunctionData, toFunctionSelector } from "viem";
import { ponsLaunchAbi } from "./abis/pons.js";
import { CREATOR_STEP_BPS, EXIT_FEE_STEP_BPS, MAX_CREATOR_BPS, MAX_EXIT_FEE_BPS } from "./addresses.js";
import { UfgError } from "./errors.js";

/** The four-byte selectors of the two Pons launch entrypoints, both named `launchTokenInstant`. */
export const ponsLaunchSelectors: readonly Hex[] = ponsLaunchAbi
  .filter((item) => item.type === "function" && item.name === "launchTokenInstant")
  .map((item) => toFunctionSelector(item).toLowerCase() as Hex);

/**
 * A fresh random salt. Rule 1: one salt serves both the Pons launch and the
 * address prediction, so it lands in the launch calldata where a keeper can
 * read it back. The SDK never takes a salt from its caller for a new launch.
 */
export function randomSalt(): Hex {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

/** Rule 5: the exit fee is 0 to 2,000 bps in steps of 10 bps (0.1%). */
export function checkExitFee(exitFeeBps: number): void {
  if (!Number.isInteger(exitFeeBps) || exitFeeBps < 0 || exitFeeBps > MAX_EXIT_FEE_BPS) {
    throw new UfgError("BAD_EXIT_FEE", `exit fee must be a whole number from 0 to ${MAX_EXIT_FEE_BPS} bps, got ${exitFeeBps}`);
  }
  if (exitFeeBps % EXIT_FEE_STEP_BPS !== 0) {
    throw new UfgError("BAD_EXIT_FEE", `exit fee must be a multiple of ${EXIT_FEE_STEP_BPS} bps (0.1%), got ${exitFeeBps}`);
  }
}

/** Rule 6: the creator share is a whole percent from 0% to 90%, in bps: 0 to 9,000 in steps of 100. 40% is 4000. */
export function checkCreatorShare(creatorBps: number): void {
  if (!Number.isInteger(creatorBps) || creatorBps < 0 || creatorBps > MAX_CREATOR_BPS || creatorBps % CREATOR_STEP_BPS !== 0) {
    throw new UfgError("BAD_CREATOR_SHARE",
      `creator share must be a multiple of ${CREATOR_STEP_BPS} bps from 0 to ${MAX_CREATOR_BPS} bps (0% to 90%), got ${creatorBps}`);
  }
}

export function checkSlippage(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new UfgError("BAD_SLIPPAGE", `slippage must be a whole number from 0 to 10,000 bps, got ${slippageBps}`);
  }
}

export type LaunchCalldata = {
  entrypoint: "launchTokenInstant";
  salt: Hex;
  recipient: Address;
  buybackEnabled: boolean;
  /** Only for the six-argument `launchTokenInstant`: the hook the launcher named. */
  hook?: Address;
};

/**
 * Salt candidates for a launch sent through another contract, such as a Safe or
 * a smart account. The wrapper's calldata embeds the same TokenParams struct,
 * whose static tail is `creatorFeeRecipient, creatorTaxBps, buybackEnabled,
 * expectedEconomics, salt`: the salt sits four words after the recipient. This
 * finds every occurrence of the recipient word whose next two words look like a
 * tax and a flag. A caller confirms a candidate by predicting the router from
 * it; a wrong one never matches. Empty when the recipient is not in the calldata
 * at all.
 */
export function findSaltCandidates(input: Hex, recipient: Address): Hex[] {
  const hex = input.slice(2).toLowerCase();
  const word = recipient.slice(2).toLowerCase().padStart(64, "0");
  const candidates: Hex[] = [];
  for (let i = hex.indexOf(word); i >= 0; i = hex.indexOf(word, i + 1)) {
    const at = (n: number) => hex.slice(i + 64 * n, i + 64 * (n + 1));
    const tax = at(1), flag = at(2), salt = at(4);
    if (salt.length !== 64 || !/^0{60}[0-9a-f]{4}$/.test(tax) || !/^0{63}[01]$/.test(flag)) continue;
    if (!candidates.includes(`0x${salt}`)) candidates.push(`0x${salt}`);
  }
  return candidates;
}

/**
 * Decodes the salt and the creator-fee recipient a Pons launch was sent with:
 * either `launchTokenInstant` overload. Null for any other call.
 */
export function decodeLaunchCalldata(input: Hex): LaunchCalldata | null {
  if (!ponsLaunchSelectors.includes(input.slice(0, 10).toLowerCase() as Hex)) return null;
  const decoded = decodeFunctionData({ abi: ponsLaunchAbi, data: input });
  if (decoded.functionName !== "launchTokenInstant") return null;
  const params = decoded.args[0];
  return {
    entrypoint: "launchTokenInstant",
    salt: params.salt,
    recipient: params.creatorFeeRecipient,
    buybackEnabled: params.buybackEnabled,
    ...(decoded.args.length === 6 ? { hook: decoded.args[5] } : {}),
  };
}
