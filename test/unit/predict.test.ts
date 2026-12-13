import {
  type Abi, type AbiParameter, type Address, type Hex, type PublicClient,
  concat, encodeAbiParameters, getAddress, getContractAddress, keccak256, toFunctionSelector, zeroAddress, zeroHash,
} from "viem";
import { describe, expect, it } from "vitest";
import { routerCreationCode, treasuryCreationCode } from "../../src/abis/ufg.js";
import {
  type FactoryConfig, UfgError, candidateTerms, create2Salt, findTerms, ponsFactoryAbi, ponsLaunchAbi, predictRouter, predictTreasury,
  readFactoryConfig, ufgFactoryAbi, ufgLaunchFeeRouterAbi,
} from "../../src/index.js";
import contracts from "../fixtures/contracts.json" with { type: "json" };

// Address prediction, terms recovery and the ABIs. No chain.
const ROUTER = "0x1111111111111111111111111111111111111111" as Address;
const SALT = `0x${"ab".repeat(32)}` as const;
const config: FactoryConfig = {
  factory: "0x2222222222222222222222222222222222222222",
  ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
  ponsEscrow: "0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C",
  ponsHook: "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc",
  splitter: "0x3333333333333333333333333333333333333333",
  localPrediction: true,
};
const creator = "0x4444444444444444444444444444444444444444" as Address;
const treasury = "0x5555555555555555555555555555555555555555" as Address;
// A factory that predicts as the local code does. Counts its calls.
const fakeClient = () => {
  const client = { calls: 0, readContract: async ({ args }: { args: [Address, Hex, number, number] }) => {
    ++client.calls;
    return [treasury, predictRouter(config, args[0], args[1], args[2], args[3])] as const;
  } };
  return client;
};

describe("address prediction", () => {
  it("hashes four values into the CREATE2 salt, as abi.encode does", () => {
    // cast keccak $(cast abi-encode "f(address,bytes32,uint16,uint16)" 0x44..44 0xab..ab 500 3000)
    expect(create2Salt(creator, SALT, 500, 3_000)).toBe("0xa0890c289973e5001adda6dfcbde36673a68df46ca1ea3e281c2b9ca3af7893e");
  });

  it("gives a different router for each creator, salt, fee, share and factory wiring", () => {
    const routers = new Set([
      predictRouter(config, creator, SALT, 500, 3_000),
      predictRouter(config, creator, SALT, 510, 3_000),
      predictRouter(config, creator, SALT, 500, 3_100),
      predictRouter(config, creator, zeroHash, 500, 3_000),
      predictRouter(config, ROUTER, SALT, 500, 3_000),
      predictRouter({ ...config, splitter: ROUTER }, creator, SALT, 500, 3_000),
      predictRouter({ ...config, factory: ROUTER }, creator, SALT, 500, 3_000),
    ]);
    expect(routers.size).toBe(7);
    expect(getAddress(predictRouter(config, creator, SALT, 500))).toBe(predictRouter(config, creator, SALT, 500, 0));
  });

  it("builds the treasury with a zero locker", () => {
    const withLocker = (locker: Address, fee: number, share: number) => {
      const feeRouter = predictRouter(config, creator, SALT, fee, share);
      const initCode = concat([treasuryCreationCode, encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint16" }], [feeRouter, config.factory, locker, fee])]);
      return getContractAddress({ opcode: "CREATE2", from: config.factory, salt: create2Salt(creator, SALT, fee, share), bytecodeHash: keccak256(initCode) });
    };
    for (const [fee, share] of [[0, 0], [500, 3_000], [2_000, 9_000]]) {
      expect(predictTreasury(config, creator, SALT, fee, share)).toBe(withLocker(zeroAddress, fee, share));
      // Any other locker gives another address.
      expect(predictTreasury(config, creator, SALT, fee, share)).not.toBe(withLocker("0xa147624fD91Da5586ED01506ddF598888e7a4631", fee, share));
    }
    expect(predictTreasury(config, creator, SALT, 500, 3_000)).not.toBe(predictTreasury(config, creator, SALT, 500, 3_100));
  });

  it("holds the creation codes that the test fixture's factory deploys", () => {
    // A factory carries the creation code of the router and of the treasury inside its own
    // code. The tests deploy the fixture's factory, so the local prediction matches it.
    const factoryCode = (contracts as unknown as { UFGFactoryV3: { bytecode: Hex } }).UFGFactoryV3.bytecode;
    expect(factoryCode.includes(routerCreationCode.slice(2))).toBe(true);
    expect(factoryCode.includes(treasuryCreationCode.slice(2))).toBe(true);
  });

  it("reads the factory's wiring and checks the local prediction against it", async () => {
    const wiring: Record<string, Address> = { PONS_FACTORY: config.ponsFactory, PONS_ESCROW: config.ponsEscrow, PONS_HOOK: config.ponsHook, SPLITTER: config.splitter };
    const factory = (router: (c: FactoryConfig) => Address) => ({ readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "predictAddresses" ? [treasury, router({ ...config, localPrediction: false })] : wiring[functionName] }) as unknown as PublicClient;
    expect(await readFactoryConfig(factory((c) => predictRouter(c, c.factory, zeroHash, 0, 0)), config.factory)).toEqual(config);
    // A factory built from other router code predicts another address.
    expect((await readFactoryConfig(factory(() => ROUTER), config.factory)).localPrediction).toBe(false);
    // An address without `PONS_HOOK` is not a UFGFactoryV3.
    const other = { readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "PONS_HOOK") throw new Error("execution reverted");
      return wiring[functionName];
    } } as unknown as PublicClient;
    await expect(readFactoryConfig(other, config.factory)).rejects.toThrow();
  });
});

describe("terms recovery", () => {
  it("lists every pair once, common pairs first", () => {
    const pairs = candidateTerms(2_000, 10, 9_000, 100);
    expect(pairs).toHaveLength(18_291);
    expect(new Set(pairs.map(([fee, share]) => `${fee}/${share}`)).size).toBe(18_291);
    expect(pairs.slice(0, 210).every(([fee, share]) => fee % 100 === 0 && share % 1_000 === 0)).toBe(true);
    expect(pairs.slice(0, 1_911).every(([fee]) => fee % 100 === 0)).toBe(true);
    expect(pairs[1_911][0] % 100).not.toBe(0);
    expect(candidateTerms()).toEqual(pairs);
  });

  it("recovers a common and a rare pair locally, with one confirming call", async () => {
    for (const [fee, share] of [[500, 3_000], [1_330, 4_700], [0, 0], [2_000, 9_000]]) {
      const client = fakeClient();
      const recipient = predictRouter(config, creator, SALT, fee, share);
      const found = await findTerms(client as unknown as PublicClient, config, creator, SALT, recipient);
      expect(found).toEqual({ exitFeeBps: fee, creatorBps: share, treasury, feeRouter: recipient });
      expect(client.calls).toBe(1);
    }
  });

  it("finds nothing for a recipient that is not a router, without a call", async () => {
    const client = fakeClient();
    expect(await findTerms(client as unknown as PublicClient, config, creator, SALT, ROUTER)).toBeNull();
    // Another creator's router is not this creator's.
    expect(await findTerms(client as unknown as PublicClient, config, creator, SALT, predictRouter(config, ROUTER, SALT, 500, 0))).toBeNull();
    expect(client.calls).toBe(0);
  });

  it("refuses to search when the local prediction does not match the factory", async () => {
    const client = fakeClient();
    const error = await findTerms(client as unknown as PublicClient, { ...config, localPrediction: false }, creator, SALT, ROUTER).catch((e) => e);
    expect(error).toBeInstanceOf(UfgError);
    expect(error.code).toBe("LOCAL_PREDICTION_MISMATCH");
    expect(client.calls).toBe(0);
  });
});

describe("ABIs", () => {
  const fragment = (abi: Abi, type: string, name: string) => {
    const found = abi.filter((item) => item.type === type && "name" in item && item.name === name);
    if (found.length !== 1) throw new Error(`${found.length} ${type} fragments named ${name}`);
    return found[0] as unknown as { inputs: AbiParameter[]; outputs: AbiParameter[] };
  };

  it("has the factory record and event without a curve, and the router's isRecipient", () => {
    expect(fragment(ufgFactoryAbi, "function", "launches").outputs.map((output) => output.name)).toEqual(["creator", "treasury", "feeRouter"]);
    expect(fragment(ufgFactoryAbi, "event", "TreasuryDeployed").inputs.map((input) => input.name))
      .toEqual(["creator", "token", "treasury", "feeRouter", "salt", "exitFeeBps", "creatorBps"]);
    expect(() => fragment(ufgFactoryAbi, "function", "PONS_HOOK")).not.toThrow();
    expect(() => fragment(ufgLaunchFeeRouterAbi, "function", "isRecipient")).not.toThrow();
  });

  it("writes the Pons slice by hand as the compiled interface has it", () => {
    // Types only: the hand-written slice and the compiled one may name things differently.
    const shape = (parameters: readonly AbiParameter[]): unknown => parameters.map((p) =>
      "components" in p ? [p.type, shape(p.components)] : p.type);
    const byHand = (ponsLaunchAbi as Abi).filter((item) => item.type === "function");
    const compiled = (ponsFactoryAbi as Abi).filter((item) => item.type === "function");
    const shared = ["feeEscrow", "defaultHook", "hookOf", "launchFee", "canLaunch", "previewLaunchEconomics", "getLaunchedToken", "getLaunchFeePolicy"];
    for (const name of shared) {
      const mine = byHand.find((item) => item.name === name)!;
      const theirs = compiled.find((item) => item.name === name)!;
      expect(toFunctionSelector(mine), name).toBe(toFunctionSelector(theirs));
      expect(shape(mine.outputs), name).toEqual(shape(theirs.outputs));
      expect(mine.stateMutability, name).toBe(theirs.stateMutability);
    }
    // The compiled interface declares the five-argument launch, which is the one the SDK sends.
    const launch = compiled.find((item) => item.name === "launchTokenInstant")!;
    const five = byHand.find((item) => item.name === "launchTokenInstant" && item.inputs.length === 5)!;
    expect(toFunctionSelector(five)).toBe(toFunctionSelector(launch));
    expect(shape(five.outputs)).toEqual(shape(launch.outputs));
    // getLaunchFeePolicy returns six fields.
    const policy = byHand.find((item) => item.name === "getLaunchFeePolicy")!.outputs[0] as { components: readonly AbiParameter[] };
    expect(policy.components).toHaveLength(6);
  });
});
