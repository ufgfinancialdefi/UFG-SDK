import { type Address, type Hex, type PublicClient, concat, encodeAbiParameters, getContractAddress, isAddressEqual, keccak256, zeroAddress, zeroHash } from "viem";
import { routerCreationCode, treasuryCreationCode, ufgFactoryAbi } from "./abis/ufg.js";
import { CREATOR_STEP_BPS, EXIT_FEE_STEP_BPS, MAX_CREATOR_BPS, MAX_EXIT_FEE_BPS } from "./addresses.js";
import { UfgError } from "./errors.js";

/** The factory's immutable values. They go into a router's address. */
export type FactoryConfig = {
  factory: Address;
  ponsFactory: Address;
  ponsEscrow: Address;
  /** The one Pons hook the factory accepts, `PONS_HOOK()`. */
  ponsHook: Address;
  splitter: Address;
  /** True when `predictRouter` matches the deployed factory, checked once by `readFactoryConfig`. */
  localPrediction: boolean;
};

/** Reads the factory's wiring, and checks that the SDK's router code predicts what the factory predicts. */
export async function readFactoryConfig(client: PublicClient, factory: Address): Promise<FactoryConfig> {
  const read = (functionName: "PONS_FACTORY" | "PONS_ESCROW" | "PONS_HOOK" | "SPLITTER") =>
    client.readContract({ address: factory, abi: ufgFactoryAbi, functionName });
  const [ponsFactory, ponsEscrow, ponsHook, splitter] = await Promise.all([read("PONS_FACTORY"), read("PONS_ESCROW"), read("PONS_HOOK"), read("SPLITTER")]);
  const config: FactoryConfig = { factory, ponsFactory, ponsEscrow, ponsHook, splitter, localPrediction: false };
  const [, onChain] = await client.readContract({ address: factory, abi: ufgFactoryAbi, functionName: "predictAddresses", args: [factory, zeroHash, 0, 0] });
  config.localPrediction = isAddressEqual(predictRouter(config, factory, zeroHash, 0, 0), onChain);
  return config;
}

/**
 * keccak256 of the router's init code. The router's constructor takes the escrow,
 * the splitter, the Pons factory, the creator and the creator share, so there is
 * one hash per creator and share; the exit fee does not change it.
 */
export function routerInitCodeHash(config: FactoryConfig, creator: Address, creatorBps = 0): Hex {
  return keccak256(concat([routerCreationCode, encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint16" }],
    [config.ponsEscrow, config.splitter, config.ponsFactory, creator, creatorBps])]));
}

/** The CREATE2 salt the factory uses: the hash of the creator, the launch salt, the exit fee and the creator share. */
export function create2Salt(creator: Address, salt: Hex, exitFeeBps: number, creatorBps: number): Hex {
  return keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }, { type: "uint16" }, { type: "uint16" }], [creator, salt, exitFeeBps, creatorBps]));
}

/**
 * The router address without a call, as `UFGFactoryV3.predictAddresses` computes it.
 * The SDK uses it only to search for the launch terms and confirms every hit on
 * chain. A launch always takes its addresses from the factory itself.
 */
export function predictRouter(config: FactoryConfig, creator: Address, salt: Hex, exitFeeBps: number, creatorBps = 0,
  initCodeHash = routerInitCodeHash(config, creator, creatorBps)): Address {
  return getContractAddress({ opcode: "CREATE2", from: config.factory, salt: create2Salt(creator, salt, exitFeeBps, creatorBps), bytecodeHash: initCodeHash });
}

/**
 * The treasury address without a call, as `UFGFactoryV3.predictAddresses` computes it.
 * The treasury's constructor takes the predicted router, the factory, the locker and
 * the exit fee. The factory always passes the zero address as the locker: Pons puts the
 * whole supply in the pool, so no locker holds coins. A launch always takes its
 * addresses from the factory itself; this is for checks.
 */
export function predictTreasury(config: FactoryConfig, creator: Address, salt: Hex, exitFeeBps: number, creatorBps = 0): Address {
  const feeRouter = predictRouter(config, creator, salt, exitFeeBps, creatorBps);
  const initCodeHash = keccak256(concat([treasuryCreationCode, encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint16" }],
    [feeRouter, config.factory, zeroAddress, exitFeeBps])]));
  return getContractAddress({ opcode: "CREATE2", from: config.factory, salt: create2Salt(creator, salt, exitFeeBps, creatorBps),
    bytecodeHash: initCodeHash });
}

export type TermsMatch = { exitFeeBps: number; creatorBps: number; treasury: Address; feeRouter: Address };

/**
 * Every (exit fee, creator share) pair the factory accepts, common pairs first:
 * 1. whole-percent fees x creator shares in tens of percent (21 x 10 = 210 pairs),
 * 2. whole-percent fees x every creator share (21 x 91 = 1,911, the first 210 included),
 * 3. the full grid (201 x 91 = 18,291).
 * Each pair appears once.
 */
export function candidateTerms(maxFee = MAX_EXIT_FEE_BPS, feeStep = EXIT_FEE_STEP_BPS, maxShare = MAX_CREATOR_BPS,
  shareStep = CREATOR_STEP_BPS): [number, number][] {
  const fees = Array.from({ length: maxFee / feeStep + 1 }, (_, i) => i * feeStep);
  const shares = Array.from({ length: maxShare / shareStep + 1 }, (_, i) => i * shareStep);
  const wholeFees = fees.filter((fee) => fee % 100 === 0);
  const tenShares = shares.filter((share) => share % 1000 === 0);
  const seen = new Set<string>();
  const out: [number, number][] = [];
  const add = (fee: number, share: number) => {
    const key = `${fee}/${share}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push([fee, share]);
  };
  for (const fee of wholeFees) for (const share of tenShares) add(fee, share);
  for (const fee of wholeFees) for (const share of shares) add(fee, share);
  for (const fee of fees) for (const share of shares) add(fee, share);
  return out;
}

/**
 * The exit fee and the creator share are hashed into the addresses but are not
 * in the launch transaction. This finds them by predicting the router locally
 * for each allowed pair, common pairs first, until it matches the recipient,
 * and confirms the hit with one call to the factory. Returns null if no pair
 * matches.
 *
 * There is no fallback to calls: the full grid is 18,291 pairs. When the SDK's
 * router creation code does not match the deployed factory, it throws
 * `LOCAL_PREDICTION_MISMATCH`.
 */
export async function findTerms(client: PublicClient, config: FactoryConfig, creator: Address, salt: Hex,
  recipient: Address): Promise<TermsMatch | null> {
  if (!config.localPrediction) {
    throw new UfgError("LOCAL_PREDICTION_MISMATCH",
      `the SDK's router creation code does not match the factory at ${config.factory}; sync routerCreationCode from the build that deployed it (npm run sync-abis -- --router-build <artifact>)`,
      { factory: config.factory });
  }
  // One init code hash per creator share; the creator is fixed for this search. The loop
  // compares raw CREATE2 output in lower case: checksumming 18,291 candidates would
  // cost more than hashing them.
  const hashes = new Map<number, Hex>();
  const prefix = concat(["0xff", config.factory]);
  const head = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [creator, salt]);
  const word = (n: number) => n.toString(16).padStart(64, "0");
  const wanted = recipient.slice(2).toLowerCase();
  for (const [fee, share] of candidateTerms()) {
    let hash = hashes.get(share);
    if (!hash) hashes.set(share, hash = routerInitCodeHash(config, creator, share));
    const s = keccak256(`${head}${word(fee)}${word(share)}`);
    if (keccak256(concat([prefix, s, hash])).slice(26) !== wanted) continue;
    const [treasury, feeRouter] = await client.readContract({ address: config.factory, abi: ufgFactoryAbi,
      functionName: "predictAddresses", args: [creator, salt, fee, share] });
    return isAddressEqual(feeRouter, recipient) ? { exitFeeBps: fee, creatorBps: share, treasury, feeRouter } : null;
  }
  return null;
}
