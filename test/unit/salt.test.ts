import { type Address, encodeFunctionData, parseAbi, zeroAddress, zeroHash } from "viem";
import { describe, expect, it } from "vitest";
import {
  checkCreatorShare, checkExitFee, checkSlippage, decodeLaunchCalldata, findSaltCandidates, ponsLaunchAbi, ponsLaunchSelectors, randomSalt,
} from "../../src/index.js";

// The salt, the launch calldata and the checks on the terms. No chain.
const ROUTER = "0x1111111111111111111111111111111111111111" as Address;
const HOOK = "0x6666666666666666666666666666666666666666" as Address;
const SALT = `0x${"ab".repeat(32)}` as const;
const params = {
  name: "Coin", symbol: "COIN", logo: "", description: "",
  socials: { twitter: "", telegram: "", discord: "", website: "", farcaster: "" },
  creatorFeeRecipient: ROUTER, creatorTaxBps: 100, buybackEnabled: false, expectedEconomics: zeroHash, salt: SALT,
};
const five = encodeFunctionData({ abi: ponsLaunchAbi, functionName: "launchTokenInstant", args: [params, 0n, zeroAddress, 0n, 0n] });
const six = encodeFunctionData({ abi: ponsLaunchAbi, functionName: "launchTokenInstant", args: [params, 0n, zeroAddress, 5n, 1n, HOOK] });

describe("salt", () => {
  it("is 32 random bytes, new on every call", () => {
    const salts = new Set(Array.from({ length: 100 }, randomSalt));
    expect(salts.size).toBe(100);
    for (const salt of salts) expect(salt).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("decodes from both launchTokenInstant overloads", () => {
    expect(ponsLaunchSelectors).toHaveLength(2);
    expect(new Set(ponsLaunchSelectors).size).toBe(2);
    expect(ponsLaunchSelectors).toContain(five.slice(0, 10));
    expect(ponsLaunchSelectors).toContain(six.slice(0, 10));
    expect(decodeLaunchCalldata(five)).toEqual({ entrypoint: "launchTokenInstant", salt: SALT, recipient: ROUTER, buybackEnabled: false });
    expect(decodeLaunchCalldata(six)).toEqual({ entrypoint: "launchTokenInstant", salt: SALT, recipient: ROUTER, buybackEnabled: false, hook: HOOK });
    const buyback = encodeFunctionData({ abi: ponsLaunchAbi, functionName: "launchTokenInstant",
      args: [{ ...params, buybackEnabled: true }, 0n, zeroAddress, 0n, 0n] });
    expect(decodeLaunchCalldata(buyback)?.buybackEnabled).toBe(true);
  });

  it("recovers salt candidates from a launch wrapped in another call", () => {
    // A Safe's execTransaction puts the inner call in a bytes argument, which lands the inner words off the outer alignment.
    const safeAbi = parseAbi(["function execTransaction(address to, uint256 value, bytes data, uint8 operation)"]);
    for (const launch of [five, six]) {
      const wrapped = encodeFunctionData({ abi: safeAbi, functionName: "execTransaction", args: [zeroAddress, 0n, launch, 0] });
      expect(findSaltCandidates(wrapped, ROUTER)).toEqual([SALT]);
      expect(findSaltCandidates(launch, ROUTER)).toEqual([SALT]);
    }
    // An address that appears without a tax and a flag after it is no candidate.
    expect(findSaltCandidates(six, HOOK)).toEqual([]);
    expect(findSaltCandidates(five, "0x4444444444444444444444444444444444444444")).toEqual([]);
    expect(findSaltCandidates("0x", ROUTER)).toEqual([]);
  });

  it("decodes nothing from another call", () => {
    const transfer = encodeFunctionData({ abi: parseAbi(["function transfer(address,uint256)"]), functionName: "transfer", args: [ROUTER, 1n] });
    expect(decodeLaunchCalldata(transfer)).toBeNull();
    expect(decodeLaunchCalldata("0x")).toBeNull();
    // A view of the Pons slice is not a launch.
    expect(decodeLaunchCalldata(encodeFunctionData({ abi: ponsLaunchAbi, functionName: "hookOf", args: [ROUTER] }))).toBeNull();
  });
});

describe("exit fee", () => {
  it("accepts 0 to 2,000 bps in 0.1% steps", () => {
    for (const fee of [0, 10, 200, 1_990, 2_000]) expect(() => checkExitFee(fee)).not.toThrow();
  });

  it("refuses anything else", () => {
    for (const fee of [-10, 1, 15, 2_001, 2_010, 1.5, Number.NaN]) {
      expect(() => checkExitFee(fee)).toThrow(expect.objectContaining({ code: "BAD_EXIT_FEE" }));
    }
  });
});

describe("creator share", () => {
  it("accepts whole percents from 0% to 90%", () => {
    for (const share of [0, 100, 4_000, 9_000]) expect(() => checkCreatorShare(share)).not.toThrow();
  });

  it("refuses anything else", () => {
    for (const share of [50, 150, 9_100, -100, 1.5, Number.NaN]) {
      expect(() => checkCreatorShare(share)).toThrow(expect.objectContaining({ code: "BAD_CREATOR_SHARE" }));
    }
  });
});

describe("slippage", () => {
  it("accepts 0 to 10,000 bps and refuses anything else", () => {
    for (const bps of [0, 50, 10_000]) expect(() => checkSlippage(bps)).not.toThrow();
    for (const bps of [-1, 10_001, 0.5]) expect(() => checkSlippage(bps)).toThrow(expect.objectContaining({ code: "BAD_SLIPPAGE" }));
  });
});
