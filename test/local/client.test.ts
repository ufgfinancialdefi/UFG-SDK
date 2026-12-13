import {
  type Abi, type Address, type Hex, type PublicClient,
  createPublicClient, custom, encodeFunctionData, getAddress, isAddressEqual, keccak256, numberToHex, parseAbi, parseEther, toFunctionSelector, toHex, zeroAddress,
} from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type CoinParams, type UfgClient, UfgError, createUfgClient, predictRouter, predictTreasury, readFactoryConfig, ufgFactoryAbi, ufgLaunchFeeRouterAbi,
} from "../../src/index.js";
import { type Anvil, deploy, fixtures, rejectsWith, startAnvil } from "../helpers.js";

// Every client function against UFGFactoryV3 and the Pons V3 mocks, on a plain anvil chain.
// Needs anvil on the PATH. Run with: npm run test:local
const COIN: CoinParams = { name: "Local Coin", symbol: "LOCAL", creatorTaxBps: 100 };
// The mock Pons terms (hook fee 1%, Pons share 30%, creator tax 1%) with a platform share of 5 bps of
// volume: UFG gets 50,000 / 1,700,000 of the creator fees.
const platformOf = (fees: bigint) => fees * 50_000n / 1_700_000n;
const ponsMock = fixtures.MockUFGPonsFactoryV3.abi;
const hookMock = fixtures.MockUFGMemeHookV3.abi;
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
]);
const REDIRECT_DELAY = toFunctionSelector("function creatorFeeRedirectDelay()");

// The terms search hashes up to 18,291 pairs per launch, so a test can pass the 5 s default when suites run in parallel.
describe("UFG SDK on the Pons V3 mocks", { timeout: 30_000 }, () => {
  let env: Anvil;
  let publicClient: PublicClient;
  let pons: Address;
  let escrow: Address;
  let hook: Address;
  let factory: Address;
  let addresses: { ponsFactory: Address; ufgFactory: Address };
  let creator: UfgClient;
  let stranger: UfgClient;
  let reader: UfgClient;
  /**
   * The mock Pons factory has no `creatorFeeRedirectDelay()`. The clients read it through
   * this value instead: a number of seconds, or null for a read that fails.
   */
  const ponsState = { redirectDelay: 3_600n as bigint | null };
  const blockNumber = async () => BigInt(await env.rpc("eth_blockNumber") as string);
  const me = () => env.wallets[0].account!.address;

  beforeAll(async () => {
    env = await startAnvil();
    // The fourth account deploys the Pons mock, so it is the mock's owner, as the Pons Safe is on the live chain.
    escrow = getAddress(await deploy(env, "MockUFGFeeEscrowV3"));
    pons = getAddress(await deploy(env, "MockUFGPonsFactoryV3", [escrow]));
    hook = await env.publicClient.readContract({ address: pons, abi: ponsMock, functionName: "defaultHook" }) as Address;
    factory = getAddress(await deploy(env, "UFGFactoryV3", [pons, await deploy(env, "MockUFGRevenueReceiverV3"), 5]));

    publicClient = createPublicClient({ chain: env.chain, pollingInterval: 50, transport: custom({
      request: async ({ method, params }) => {
        const call = method === "eth_call" ? (params as [{ to?: Address; data?: Hex; input?: Hex }])[0] : undefined;
        if (call?.to && isAddressEqual(call.to, pons) && (call.data ?? call.input)?.startsWith(REDIRECT_DELAY)) {
          if (ponsState.redirectDelay === null) throw new Error("execution reverted");
          return numberToHex(ponsState.redirectDelay, { size: 32 });
        }
        return env.publicClient.transport.request({ method, params });
      },
    }) }) as PublicClient;
    addresses = { ponsFactory: pons, ufgFactory: factory };
    const client = (i: number) => createUfgClient({ publicClient, walletClient: env.wallets[i], addresses });
    [creator, stranger] = [client(0), client(2)];
    reader = createUfgClient({ publicClient, addresses });
  }, 60_000);

  afterAll(() => env?.stop());

  /** Sends a call from the fourth account, the owner of the Pons mock, and waits for it. */
  async function call(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], value?: bigint) {
    const hash = await env.wallets[3].writeContract({ address, abi, functionName, args, value, gas: 2_000_000n,
      account: env.wallets[3].account!, chain: env.chain } as Parameters<typeof env.wallets[3]["writeContract"]>[0]);
    const receipt = await env.publicClient.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
  }
  const onPons = (functionName: string, args: readonly unknown[]) => call(pons, ponsMock, functionName, args);
  const fund = (router: Address, amount: bigint) => call(escrow, fixtures.MockUFGFeeEscrowV3.abi, "fund", [router], amount);

  /** Sends a prepared launch without deploying its treasury, as a creator whose site stopped after the launch would. */
  async function launchOnly(exitFeeBps: number, creatorBps = 0, change: { recipient?: Address; salt?: Hex; buybackEnabled?: boolean } = {}) {
    const prepared = await creator.prepareLaunch(COIN, exitFeeBps, { creatorBps });
    const [params, ...rest] = prepared.request.args;
    const args = [{ ...params, creatorFeeRecipient: change.recipient ?? params.creatorFeeRecipient, salt: change.salt ?? params.salt,
      buybackEnabled: change.buybackEnabled ?? false }, ...rest] as const;
    const hash = await env.wallets[0].writeContract({ ...prepared.request, args, account: env.wallets[0].account!, chain: env.chain });
    await env.publicClient.waitForTransactionReceipt({ hash });
    const token = await env.publicClient.readContract({ address: pons, abi: ponsMock, functionName: "lastToken" }) as Address;
    return { prepared, hash, token };
  }

  const predicted = (salt: Hex, fee: number, share: number) =>
    env.publicClient.readContract({ address: factory, abi: ufgFactoryAbi, functionName: "predictAddresses", args: [me(), salt, fee, share] });

  it("reads the factory's wiring and predicts its routers and treasuries locally", async () => {
    const config = await readFactoryConfig(env.publicClient, factory);
    expect(config).toMatchObject({ factory, localPrediction: true, ponsFactory: pons, ponsEscrow: escrow, ponsHook: hook });
    for (const [fee, share] of [[0, 0], [10, 100], [500, 3_000], [1_330, 4_700], [2_000, 9_000]]) {
      const salt = keccak256(toHex(`${fee}/${share}`));
      const [treasury, router] = await predicted(salt, fee, share);
      expect(predictRouter(config, me(), salt, fee, share)).toBe(router);
      // The factory hashes a zero locker into the treasury's address.
      expect(predictTreasury(config, me(), salt, fee, share)).toBe(treasury);
    }
    expect(creator.addresses).toEqual(addresses);
    // A client without addresses, on a chain the SDK has none for.
    const bare = createUfgClient({ publicClient: env.publicClient, walletClient: env.wallets[0] });
    await rejectsWith(bare.prepareLaunch(COIN, 500), "NO_FACTORY");
    await rejectsWith(bare.getRegistration(me()), "NO_FACTORY");
  });

  it("prepares a launch that follows the rules, with the value rule for a dev buy", async () => {
    const launchFee = await env.publicClient.readContract({ address: pons, abi: ponsMock, functionName: "launchFee" }) as bigint;
    const a = await creator.prepareLaunch(COIN, 500, { creatorBps: 4_000 });
    const b = await creator.prepareLaunch(COIN, 500, { creatorBps: 4_000 });
    expect(a.salt).not.toBe(b.salt);
    expect(a).toMatchObject({ factory, exitFeeBps: 500, creatorBps: 4_000, creator: me() });
    expect(await predicted(a.salt, 500, 4_000)).toEqual([a.treasury, a.feeRouter]);
    expect(a.request.address).toBe(pons);
    expect(a.request.functionName).toBe("launchTokenInstant");
    // The five-argument overload: params, config, quote, dev buy, minimum out.
    expect(a.request.args).toHaveLength(5);
    const [params, configId, pairToken, devBuyQuote, minDevBuyOut] = a.request.args;
    expect(params).toMatchObject({ salt: a.salt, creatorFeeRecipient: a.feeRouter, buybackEnabled: false, creatorTaxBps: 100 });
    expect([configId, pairToken, devBuyQuote, minDevBuyOut]).toEqual([0n, zeroAddress, 0n, 0n]);
    expect(a.request.value).toBe(launchFee);
    expect(a.transaction).toEqual({ from: me(), to: pons, value: launchFee,
      data: encodeFunctionData({ abi: a.request.abi, functionName: "launchTokenInstant", args: a.request.args }) });
    expect(a.approval).toBeUndefined();
    expect((await creator.prepareLaunch(COIN, 500)).creatorBps).toBe(0);

    // ETH quote: the value is the launch fee plus the dev buy.
    const buy = parseEther("0.25");
    const eth = await creator.prepareLaunch({ ...COIN, devBuyQuote: buy, minDevBuyOut: 7n }, 500);
    expect(eth.request.args.slice(3)).toEqual([buy, 7n]);
    expect(eth.request.value).toBe(launchFee + buy);
    expect(eth.transaction.value).toBe(launchFee + buy);
    expect(eth.approval).toBeUndefined();

    // Token quote: the value is the launch fee alone, and the creator approves the Pons factory for the dev buy first.
    const quote = getAddress(await deploy(env, "MockERC20", [parseEther("1000")], env.wallets[0]));
    const token = await creator.prepareLaunch({ ...COIN, pairToken: quote, devBuyQuote: buy }, 500);
    expect(token.request.args.slice(2)).toEqual([quote, buy, 0n]);
    expect(token.request.value).toBe(launchFee);
    expect(token.approval).toMatchObject({ token: quote, spender: pons, amount: buy,
      request: { address: quote, functionName: "approve", args: [pons, buy] }, transaction: { from: me(), to: quote, value: 0n } });
    // No dev buy, no approval.
    expect((await creator.prepareLaunch({ ...COIN, pairToken: quote }, 500)).approval).toBeUndefined();

    await rejectsWith(creator.prepareLaunch(COIN, 505), "BAD_EXIT_FEE");
    await rejectsWith(creator.prepareLaunch(COIN, 2_010), "BAD_EXIT_FEE");
    await rejectsWith(creator.prepareLaunch(COIN, 500, { creatorBps: 9_100 }), "BAD_CREATOR_SHARE");
    await rejectsWith(creator.prepareLaunch(COIN, 500, { creatorBps: 4_050 }), "BAD_CREATOR_SHARE");
    await rejectsWith(creator.prepareLaunch({ ...COIN, devBuyQuote: -1n }, 500), "BAD_DEV_BUY");
    await rejectsWith(creator.prepareLaunch({ ...COIN, minDevBuyOut: 1n }, 500), "BAD_DEV_BUY");
    await rejectsWith(reader.prepareLaunch(COIN, 500), "NO_WALLET");
    // A reader can prepare a launch for a named creator.
    expect((await reader.prepareLaunch(COIN, 500, { creator: me() })).creator).toBe(me());
    await onPons("setDenied", [me(), true]);
    await rejectsWith(creator.prepareLaunch(COIN, 500), "CANNOT_LAUNCH");
    await onPons("setDenied", [me(), false]);
  });

  it("refuses to prepare a launch when Pons no longer fits the factory, and keeps the rest working", async () => {
    expect(await creator.checkLaunchCompatibility()).toEqual({ ponsHook: hook, ponsEscrow: escrow });
    const existing = await creator.launchWithTreasury(COIN, 500);
    const incompatible = async (check: string) => {
      const error = await creator.prepareLaunch(COIN, 500).catch((e) => e);
      expect(error).toBeInstanceOf(UfgError);
      expect(error.code).toBe("PONS_INCOMPATIBLE");
      expect(error.details.check).toBe(check);
      await rejectsWith(creator.checkLaunchCompatibility(), "PONS_INCOMPATIBLE");
      await rejectsWith(creator.launchWithTreasury(COIN, 500), "PONS_INCOMPATIBLE");
      // Only the launch is off: the coins that exist are still read.
      expect((await reader.getTreasury(existing.token))?.treasury).toBe(existing.treasury);
      return error as UfgError;
    };
    const otherEscrow = getAddress(await deploy(env, "MockUFGFeeEscrowV3"));
    const otherHook = getAddress(await deploy(env, "MockUFGMemeHookV3", [escrow]));

    // 1. Pons switched its default hook.
    await onPons("setDefaultHook", [otherHook]);
    expect((await incompatible("defaultHook")).details).toMatchObject({ expected: hook, actual: otherHook });
    await onPons("setDefaultHook", [hook]);
    // 2. Pons names another escrow.
    await onPons("setEscrow", [otherEscrow]);
    expect((await incompatible("factoryEscrow")).details).toMatchObject({ expected: escrow, actual: otherEscrow });
    await onPons("setEscrow", [escrow]);
    // 3. The hook pays another escrow.
    await call(hook, hookMock, "setEscrow", [otherEscrow]);
    expect((await incompatible("hookEscrow")).details).toMatchObject({ expected: escrow, actual: otherEscrow });
    await call(hook, hookMock, "setEscrow", [escrow]);
    // A value that cannot be read: a default hook without code.
    await onPons("setDefaultHook", [env.wallets[2].account!.address]);
    await incompatible("unreadable");
    await onPons("setDefaultHook", [hook]);
    // A factory built for another Pons factory.
    const otherPons = await deploy(env, "MockUFGPonsFactoryV3", [escrow]);
    const mixed = createUfgClient({ publicClient: env.publicClient, walletClient: env.wallets[0], addresses: { ponsFactory: otherPons, ufgFactory: factory } });
    expect(await mixed.prepareLaunch(COIN, 500).catch((e) => e)).toMatchObject({ code: "PONS_INCOMPATIBLE", details: { check: "ponsFactory" } });
    // An address that is not a UFGFactoryV3: it has no PONS_HOOK.
    const notFactory = createUfgClient({ publicClient: env.publicClient, walletClient: env.wallets[0], addresses: { ponsFactory: pons, ufgFactory: escrow } });
    expect(await notFactory.prepareLaunch(COIN, 500).catch((e) => e)).toMatchObject({ code: "PONS_INCOMPATIBLE", details: { check: "unreadable" } });

    expect((await creator.prepareLaunch(COIN, 500)).factory).toBe(factory);
  });

  it("launches with a treasury, then reads, collects, releases and redeems", async () => {
    const from = (await blockNumber()) + 1n;
    let sent: Hex | undefined;
    const launch = await creator.launchWithTreasury(COIN, 500, { creatorBps: 4_000, onLaunchSent: (hash) => { sent = hash; } });
    const to = await blockNumber();
    expect(sent).toBe(launch.launchTxHash);
    expect(launch).toMatchObject({ factory, creator: me(), exitFeeBps: 500, creatorBps: 4_000 });
    expect(launch.deployTxHash).toBeDefined();
    expect(launch.approveTxHash).toBeUndefined();
    expect(await predicted(launch.salt, 500, 4_000)).toEqual([launch.treasury, launch.feeRouter]);
    expect(await reader.getRegistration(launch.token)).toEqual({ creator: me(), treasury: launch.treasury, feeRouter: launch.feeRouter, factory });
    expect(await reader.findTreasuries(from, to)).toEqual([{
      token: launch.token, creator: me(), treasury: launch.treasury, feeRouter: launch.feeRouter, factory,
      salt: launch.salt, exitFeeBps: 500, creatorBps: 4_000, blockNumber: to, txHash: launch.deployTxHash,
    }]);
    // The Pons record has no curve and is in the pool phase from the start.
    const record = await env.publicClient.readContract({ address: pons, abi: ponsMock, functionName: "getLaunchedToken", args: [launch.token] }) as
      { curve: Address; phase: number; creatorFeeRecipient: Address };
    expect(record).toMatchObject({ curve: zeroAddress, phase: 2, creatorFeeRecipient: launch.feeRouter });

    // Fees reach the escrow for the router, and a buyer takes coins from the pool stand-in.
    const fees = parseEther("1.7");
    const platform = platformOf(fees);
    const share = (fees - platform) * 4_000n / 10_000n;
    await fund(launch.feeRouter, fees);
    const held = parseEther("1000000");
    await onPons("giveTokens", [launch.token, env.wallets[1].account!.address, held]);

    // The fees wait in the escrow. The state counts them, minus UFG's slice and the creator share.
    const before = (await reader.getTreasury(launch.token))!;
    expect(before).toMatchObject({ factory, quote: zeroAddress, exitFeeBps: 500, creatorBps: 4_000, creatorOwed: 0n, reserve: 0n });
    expect(before.claimable).toBe(fees - platform - share);
    // No locker holds coins: every coin counts.
    expect(before.effectiveSupply).toBe(10n ** 27n);
    expect(before.backingPerToken).toBe(before.claimable * 10n ** 18n / before.effectiveSupply);
    const quote = await reader.quoteRedeem(launch.token, held);
    expect(quote).toBe(held * before.claimable / before.effectiveSupply * 9_500n / 10_000n);
    const idle = await reader.getCollectable(launch.token);
    expect(idle).toMatchObject({ treasury: launch.treasury, feeRouter: launch.feeRouter, quote: zeroAddress,
      claimable: fees - platform - share, pendingPlatformFees: 0n, creatorOwed: 0n });
    expect(await reader.getCreatorShare(launch.token)).toEqual({ creator: me(), creatorBps: 4_000, creatorOwed: 0n, totalCreatorFees: 0n });

    // Collect books UFG's slice and the creator share, and pays the rest to the treasury. The quote does not move.
    await rejectsWith(reader.collect(launch.token), "NO_WALLET");
    const collected = await stranger.collect(launch.token);
    expect(collected).toMatchObject({ claimed: fees - platform - share, platformFee: platform, creatorCredited: share, feeClaimFailed: false });
    expect(await reader.getCollectable(launch.token)).toMatchObject({ claimable: 0n, pendingPlatformFees: platform, creatorOwed: share });
    expect((await reader.getTreasury(launch.token))!).toMatchObject({ reserve: fees - platform - share, claimable: 0n, creatorOwed: share });
    expect(await reader.quoteRedeem(launch.token, held)).toBe(quote);
    expect((await stranger.collect(launch.token)).claimed).toBe(0n);

    expect((await stranger.releasePlatformFees(launch.token)).released).toBe(platform);
    expect((await stranger.releasePlatformFees(launch.token)).released).toBe(0n);
    const balance = await env.publicClient.getBalance({ address: me() });
    expect((await stranger.releaseCreatorFees(launch.token)).released).toBe(share);
    expect(await env.publicClient.getBalance({ address: me() }) - balance).toBe(share);
    expect((await stranger.releaseCreatorFees(launch.token)).released).toBe(0n);
    expect(await reader.getCreatorShare(launch.token)).toMatchObject({ creatorOwed: 0n, totalCreatorFees: share });

    // More fees: the keeper call collects and releases in one go.
    await fund(launch.feeRouter, fees);
    const kept = await stranger.collectAndRelease(launch.token);
    expect(kept.collect.creatorCredited).toBe(share);
    expect(kept.release?.released).toBe(share);

    // A holder redeems. The redemption claims the fees that arrived since, before it pays.
    await fund(launch.feeRouter, fees);
    const buyer = createUfgClient({ publicClient, walletClient: env.wallets[1], addresses });
    await rejectsWith(buyer.redeem(launch.token, held, 10_001), "BAD_SLIPPAGE");
    const state = (await reader.getTreasury(launch.token))!;
    const receiver = env.wallets[2].account!.address;
    const receiverBalance = await env.publicClient.getBalance({ address: receiver });
    const redeemed = await buyer.redeem(launch.token, held, 50, { to: receiver });
    expect(redeemed.approveTxHash).toBeDefined();
    expect(redeemed.quote).toBe(held * (state.reserve + state.claimable) / state.effectiveSupply * 9_500n / 10_000n);
    expect(redeemed.minOut).toBe(redeemed.quote * 9_950n / 10_000n);
    expect(redeemed.paid).toBe(redeemed.quote);
    expect(redeemed.feeClaimFailed).toBe(false);
    expect(await env.publicClient.getBalance({ address: receiver }) - receiverBalance).toBe(redeemed.paid);
    expect(await env.publicClient.readContract({ address: launch.token, abi: erc20, functionName: "balanceOf", args: [env.wallets[1].account!.address] })).toBe(0n);
    expect((await reader.getTreasury(launch.token))!.claimable).toBe(0n);

    // A coin without a treasury.
    const none = env.wallets[3].account!.address;
    expect(await reader.getRegistration(none)).toBeNull();
    expect(await reader.getTreasury(none)).toBeNull();
    await rejectsWith(reader.quoteRedeem(none, 1n), "NO_TREASURY");
    await rejectsWith(reader.getCollectable(none), "NO_TREASURY");
    await rejectsWith(reader.getCreatorShare(none), "NO_TREASURY");
  });

  it("lets only the creator withdraw the share, to any address", async () => {
    const launch = await creator.launchWithTreasury(COIN, 200, { creatorBps: 9_000 });
    const fees = parseEther("1");
    const share = (fees - platformOf(fees)) * 9_000n / 10_000n;
    await fund(launch.feeRouter, fees);
    const elsewhere = env.wallets[3].account!.address;
    await rejectsWith(stranger.withdrawCreator(launch.token, elsewhere), "NOT_CREATOR");
    await rejectsWith(creator.withdrawCreator(launch.token, zeroAddress), "BAD_RECIPIENT");
    await rejectsWith(creator.withdrawCreator(launch.token, launch.feeRouter), "BAD_RECIPIENT");
    // Nothing is booked until a collect.
    expect((await creator.withdrawCreator(launch.token, elsewhere)).withdrawn).toBe(0n);
    const before = await env.publicClient.getBalance({ address: elsewhere });
    const withdrawn = await creator.withdrawCreator(launch.token, elsewhere, { collectFirst: true });
    expect(withdrawn.withdrawn).toBe(share);
    expect(withdrawn.collectTxHash).toBeDefined();
    expect(await env.publicClient.getBalance({ address: elsewhere }) - before).toBe(share);
    // The treasury got the other 10%.
    expect((await reader.getTreasury(launch.token))!.reserve).toBe(fees - platformOf(fees) - share);
    const built = await reader.buildReleaseCreatorFees(launch.token);
    expect(built).toEqual({ to: launch.feeRouter, data: encodeFunctionData({ abi: ufgLaunchFeeRouterAbi, functionName: "releaseCreatorFees" }) });
  });

  it("handles a creator contract that refuses ETH, launched through itself", async () => {
    // The creator is a contract with no way to receive ETH. It sends the Pons launch itself, so the
    // launch is wrapped: the keeper must read the salt from the contract call's calldata.
    const rejecter = await deploy(env, "MockUFGEthRejectingCreatorV3");
    const exec = async (target: Address, data: Hex, value = 0n) => {
      const hash = await env.wallets[0].writeContract({ address: rejecter, abi: fixtures.MockUFGEthRejectingCreatorV3.abi, functionName: "exec",
        args: [target, data], value, account: env.wallets[0].account!, chain: env.chain });
      await env.publicClient.waitForTransactionReceipt({ hash });
      return hash;
    };
    const prepared = await reader.prepareLaunch(COIN, 500, { creator: rejecter, creatorBps: 5_000 });
    const from = (await blockNumber()) + 1n;
    const hash = await exec(prepared.transaction.to, prepared.transaction.data, prepared.transaction.value);
    const to = await blockNumber();

    expect(await reader.readLaunch(hash)).toBeNull();
    const plan = await reader.planDeploy(hash);
    expect(plan).toMatchObject({ action: "deploy", exitFeeBps: 500, creatorBps: 5_000, feeRouter: prepared.feeRouter });
    expect(plan.facts?.entrypoint).toBe("wrapped");
    expect((await reader.findLaunches(from, to))[0]).toMatchObject({ txHash: hash, status: "waiting", creator: getAddress(rejecter) });
    const deployed = await stranger.deployFor(hash);
    expect(deployed.treasury).toBe(prepared.treasury);

    const fees = parseEther("1");
    const share = (fees - platformOf(fees)) * 5_000n / 10_000n;
    await fund(deployed.feeRouter, fees);
    expect((await stranger.collect(deployed.token)).creatorCredited).toBe(share);
    await rejectsWith(stranger.releaseCreatorFees(deployed.token), "CREATOR_REJECTS");

    // The keeper's call still collects, and hands back the failed release instead of throwing.
    await fund(deployed.feeRouter, fees);
    const both = await stranger.collectAndRelease(deployed.token);
    expect(both.collect.creatorCredited > 0n).toBe(true);
    expect(both.release).toBeUndefined();
    expect((both.releaseError as { code?: string } | undefined)?.code).toBe("CREATOR_REJECTS");

    // The creator takes the share elsewhere with the unsent call, sent from its own contract.
    const owed = (await reader.getCreatorShare(deployed.token)).creatorOwed;
    const receiver = env.wallets[3].account!.address;
    const before = await env.publicClient.getBalance({ address: receiver });
    const built = await reader.buildWithdrawCreator(deployed.token, receiver);
    await exec(built.to, built.data);
    expect(await env.publicClient.getBalance({ address: receiver }) - before).toBe(owed);
    expect((await reader.getCreatorShare(deployed.token)).creatorOwed).toBe(0n);
  });

  it("launches a coin quoted in a token with a dev buy, and approves the Pons factory only when needed", async () => {
    const quote = getAddress(await deploy(env, "MockERC20", [parseEther("1000")], env.wallets[0]));
    const allowance = () => env.publicClient.readContract({ address: quote, abi: erc20, functionName: "allowance", args: [me(), pons] });
    const buy = parseEther("5");
    const launch = await creator.launchWithTreasury({ ...COIN, pairToken: quote, devBuyQuote: buy }, 200);
    expect(launch.approveTxHash).toBeDefined();
    // The mock does not take the dev buy, so the allowance stays.
    expect(await allowance()).toBe(buy);
    expect((await reader.getTreasury(launch.token))!.quote).toBe(quote);

    const again = await creator.launchWithTreasury({ ...COIN, pairToken: quote, devBuyQuote: buy }, 200);
    expect(again.approveTxHash).toBeUndefined();
    // The fees of a token-quoted coin arrive and leave in the token.
    const fees = parseEther("17");
    const approve = await env.wallets[0].writeContract({ address: quote, abi: parseAbi(["function approve(address, uint256) returns (bool)"]),
      functionName: "approve", args: [escrow, fees], account: env.wallets[0].account!, chain: env.chain });
    await env.publicClient.waitForTransactionReceipt({ hash: approve });
    const funded = await env.wallets[0].writeContract({ address: escrow, abi: fixtures.MockUFGFeeEscrowV3.abi, functionName: "fundToken",
      args: [again.feeRouter, quote, fees], account: env.wallets[0].account!, chain: env.chain });
    await env.publicClient.waitForTransactionReceipt({ hash: funded });
    expect((await reader.getTreasury(again.token))!.claimable).toBe(fees - platformOf(fees));
    expect((await stranger.collect(again.token)).claimed).toBe(fees - platformOf(fees));
    expect(await env.publicClient.readContract({ address: quote, abi: erc20, functionName: "balanceOf", args: [again.treasury] })).toBe(fees - platformOf(fees));
  });

  it("keeper: reads a missed launch from its calldata and its event, and deploys it", async () => {
    const { prepared, hash, token } = await launchOnly(1_330, 4_700);
    const facts = (await reader.readLaunch(hash))!;
    expect(facts).toEqual({ txHash: hash, entrypoint: "launchTokenInstant", salt: prepared.salt, recipient: prepared.feeRouter,
      token, creator: me(), buybackEnabled: false });
    const plan = await reader.planDeploy(hash);
    expect(plan).toMatchObject({ action: "deploy", factory, exitFeeBps: 1_330, creatorBps: 4_700,
      treasury: prepared.treasury, feeRouter: prepared.feeRouter });
    expect(await reader.getRegistration(token)).toBeNull();
    expect(await reader.getTreasury(token)).toBeNull();

    const deployed = await stranger.deployFor(hash);
    expect(deployed).toMatchObject({ token, factory, exitFeeBps: 1_330, creatorBps: 4_700, treasury: prepared.treasury,
      feeRouter: prepared.feeRouter, launchTxHash: hash });
    await rejectsWith(stranger.deployFor(hash), "ALREADY_DEPLOYED");

    // A transaction that is not a launch.
    const transfer = await env.wallets[3].sendTransaction({ to: env.wallets[2].account!.address, value: 1n,
      account: env.wallets[3].account!, chain: env.chain });
    await env.publicClient.waitForTransactionReceipt({ hash: transfer });
    expect(await reader.readLaunch(transfer)).toBeNull();
    await rejectsWith(stranger.deployFor(transfer), "NOT_A_LAUNCH");
  });

  it("keeper: refuses a launch with another recipient, with buyback on or on another hook, and lets the creator rescue", async () => {
    const other = await launchOnly(500, 0, { recipient: env.wallets[2].account!.address });
    await rejectsWith(stranger.deployFor(other.hash), "NOT_A_UFG_LAUNCH");

    const buybackSalt = keccak256(toHex("buyback"));
    const [, buybackRouter] = await predicted(buybackSalt, 500, 0);
    const buyback = await launchOnly(500, 0, { recipient: buybackRouter, salt: buybackSalt, buybackEnabled: true });
    expect((await reader.readLaunch(buyback.hash))!.buybackEnabled).toBe(true);
    await rejectsWith(stranger.deployFor(buyback.hash), "BUYBACK_ON");

    // A coin on a hook the factory does not accept: the mock moves it there.
    const hooked = await launchOnly(500, 1_000);
    const otherHook = await deploy(env, "MockUFGMemeHookV3", [escrow]);
    await onPons("setHookOf", [hooked.token, otherHook]);
    expect(await reader.planDeploy(hooked.hash)).toMatchObject({ action: "skip", code: "WRONG_HOOK" });
    await rejectsWith(stranger.deployFor(hooked.hash), "WRONG_HOOK");

    // Only the creator can rescue, and the SDK finds the terms.
    await rejectsWith(stranger.rescue(hooked.token, hooked.prepared.salt), "NOT_CREATOR");
    await rejectsWith(creator.rescue(hooked.token, keccak256(toHex("wrong salt"))), "NOT_A_UFG_LAUNCH");
    expect(await reader.isRescued(hooked.token)).toBe(false);
    const rescued = await creator.rescue(hooked.token, hooked.prepared.salt);
    expect(rescued).toMatchObject({ factory, exitFeeBps: 500, creatorBps: 1_000, feeRouter: hooked.prepared.feeRouter });
    const record = await env.publicClient.readContract({ address: pons, abi: ponsMock, functionName: "getLaunchedToken", args: [hooked.token] }) as
      { creatorFeeRecipient: Address };
    expect(record.creatorFeeRecipient).toBe(me());
    expect(await reader.isRescued(hooked.token)).toBe(true);
    expect(await reader.getRegistration(hooked.token)).toBeNull();
    await rejectsWith(stranger.deployFor(hooked.hash), "RESCUED");

    // With the terms passed in, the rescue needs no search. Wrong terms do not match.
    await rejectsWith(creator.rescue(buyback.token, buybackSalt, 510, { creatorBps: 0 }), "NOT_A_UFG_LAUNCH");
    await rejectsWith(creator.rescue(buyback.token, buybackSalt, 505), "BAD_EXIT_FEE");
    const explicit = await creator.rescue(buyback.token, buybackSalt, 500, { creatorBps: 0 });
    expect(explicit).toMatchObject({ factory, feeRouter: buybackRouter });
  });

  it("keeper: scans a block range, sorts the launches, and shows one that waits past the redirect delay", async () => {
    const from = (await blockNumber()) + 1n;
    const deployed = await creator.launchWithTreasury(COIN, 0);
    const waiting = await launchOnly(700, 2_000);
    const buybackSalt = keccak256(toHex("scan buyback"));
    const [, buybackRouter] = await predicted(buybackSalt, 200, 0);
    const buyback = await launchOnly(200, 0, { recipient: buybackRouter, salt: buybackSalt, buybackEnabled: true });
    await launchOnly(200, 0, { recipient: env.wallets[2].account!.address });
    const to = await blockNumber();

    expect(await reader.getRedirectDelay()).toBe(3_600n);
    const launches = await reader.findLaunches(from, to);
    expect(launches.map((l) => [l.txHash, l.status])).toEqual([
      [deployed.launchTxHash, "deployed"], [waiting.hash, "waiting"], [buyback.hash, "blocked"],
    ]);
    const [done, waits, blocked] = launches;
    expect(done.registration).toMatchObject({ treasury: deployed.treasury, factory });
    // A launch with a treasury does not wait.
    expect(done.overdue).toBeUndefined();
    expect(done.waitedSeconds).toBeUndefined();
    expect(waits).toMatchObject({ token: waiting.token, creator: me(), recipient: waiting.prepared.feeRouter, pairToken: zeroAddress,
      redirectDelay: 3_600n, overdue: false });
    expect(waits.plan).toMatchObject({ action: "deploy", factory, exitFeeBps: 700, creatorBps: 2_000 });
    expect(waits.waitedSeconds! < 3_600n).toBe(true);
    expect(blocked.plan).toMatchObject({ action: "skip", code: "BUYBACK_ON" });
    expect(blocked.overdue).toBe(false);
    expect(launches.every((launch) => launch.creator === me())).toBe(true);
    expect(await reader.findLaunches(from, to, { creator: env.wallets[2].account!.address })).toEqual([]);
    expect(await reader.findLaunches(from, to, { step: 1n })).toHaveLength(3);

    // Pons shortens the delay: the same launch is now overdue.
    ponsState.redirectDelay = 0n;
    expect((await reader.findLaunches(from, to))[1]).toMatchObject({ status: "waiting", redirectDelay: 0n, overdue: true });
    // The delay cannot be read: the launch still shows how long it waits, and `overdue` is not set.
    ponsState.redirectDelay = null;
    const unread = (await reader.findLaunches(from, to))[1];
    expect(unread.status).toBe("waiting");
    expect(unread.overdue).toBeUndefined();
    expect(unread.redirectDelay).toBeUndefined();
    expect(unread.waitedSeconds).toBeDefined();
    await expect(reader.getRedirectDelay()).rejects.toThrow();
    ponsState.redirectDelay = 3_600n;

    // An hour passes without a treasury.
    await env.rpc("evm_increaseTime", [3_600]);
    await env.rpc("evm_mine");
    const late = (await reader.findLaunches(from, to))[1];
    expect(late).toMatchObject({ status: "waiting", overdue: true, launchedAt: waits.launchedAt });
    expect(late.waitedSeconds! >= 3_600n).toBe(true);

    // The keeper deploys it. Late loses nothing here: no redirect happened.
    await stranger.deployFor(waiting.hash);
    const after = (await reader.findLaunches(from, to))[1];
    expect(after.status).toBe("deployed");
    expect(after.overdue).toBeUndefined();

    // Rescued coins stay visible as blocked.
    await creator.rescue(buyback.token, buybackSalt);
    const rescued = (await reader.findLaunches(from, to))[2];
    expect(rescued.status).toBe("blocked");
    expect(rescued.plan).toMatchObject({ action: "skip", code: "RESCUED" });
  });

  it("reports the five recipient statuses, and never a redirect from a failed read", async () => {
    const pending = await launchOnly(500, 3_000);
    // pending: the SDK finds the launch by its event, and its salt and recipient give this creator's router.
    expect(await reader.getRecipientStatus(pending.token)).toBe("pending");
    expect(await reader.getRecipientStatus(pending.token, { launchTxHash: pending.hash })).toBe("pending");
    // unknown: a Pons coin without a treasury that is not a UFG launch.
    const foreign = await launchOnly(500, 0, { recipient: env.wallets[2].account!.address });
    expect(await reader.getRecipientStatus(foreign.token)).toBe("unknown");
    // unknown: the launch is older than the blocks searched, or the hash is of another launch.
    expect(await reader.getRecipientStatus(pending.token, { lookbackBlocks: 1n })).toBe("unknown");
    expect(await reader.getRecipientStatus(pending.token, { launchTxHash: foreign.hash })).toBe("unknown");
    // pending: a UFG launch with buyback on waits for its creator's rescue. rescued: after it.
    const buybackSalt = keccak256(toHex("status buyback"));
    const [, buybackRouter] = await predicted(buybackSalt, 500, 0);
    const buyback = await launchOnly(500, 0, { recipient: buybackRouter, salt: buybackSalt, buybackEnabled: true });
    expect(await reader.getRecipientStatus(buyback.token)).toBe("pending");
    await creator.rescue(buyback.token, buybackSalt);
    expect(await reader.getRecipientStatus(buyback.token)).toBe("rescued");

    await stranger.deployFor(pending.hash);
    const { token } = pending;
    const router = pending.prepared.feeRouter;
    const isRecipient = () => env.publicClient.readContract({ address: router, abi: ufgLaunchFeeRouterAbi, functionName: "isRecipient" });
    expect(await reader.getRecipientStatus(token)).toBe("active");
    expect(await isRecipient()).toBe(true);

    // unknown: the Pons record cannot be read. The router's own view is false then, which proves nothing.
    await onPons("setFailRecords", [true]);
    expect(await isRecipient()).toBe(false);
    expect(await reader.getRecipientStatus(token)).toBe("unknown");
    await onPons("setFailRecords", [false]);
    // unknown: the record is missing.
    await onPons("setRecordExists", [token, false]);
    expect(await isRecipient()).toBe(false);
    expect(await reader.getRecipientStatus(token)).toBe("unknown");
    await onPons("setRecordExists", [token, true]);
    // unknown: the record names another token.
    await onPons("setRecordToken", [token, env.wallets[2].account!.address]);
    expect(await isRecipient()).toBe(false);
    expect(await reader.getRecipientStatus(token)).toBe("unknown");
    await onPons("setRecordToken", [token, token]);
    expect(await reader.getRecipientStatus(token)).toBe("active");
    // unknown: an address Pons never launched, and a client whose RPC fails.
    expect(await reader.getRecipientStatus(env.wallets[2].account!.address)).toBe("unknown");
    const down = createUfgClient({ addresses, publicClient: createPublicClient({ chain: env.chain,
      transport: custom({ request: async () => { throw new Error("rpc down"); } }, { retryCount: 0 }) }) as PublicClient });
    expect(await down.getRecipientStatus(token)).toBe("unknown");

    // redirected: the Pons owner names another recipient. The reserve and redemptions stay.
    await fund(router, parseEther("1"));
    await onPons("setCreatorFeeRecipient", [token, env.wallets[2].account!.address]);
    expect(await isRecipient()).toBe(false);
    expect(await reader.getRecipientStatus(token)).toBe("redirected");
    const state = (await reader.getTreasury(token))!;
    expect(state.claimable > 0n).toBe(true);
    expect((await stranger.collect(token)).claimed).toBe(state.claimable);
    // A failed read after the redirect is unknown again, not redirected.
    await onPons("setFailRecords", [true]);
    expect(await reader.getRecipientStatus(token)).toBe("unknown");
    await onPons("setFailRecords", [false]);
    expect(await reader.getRecipientStatus(token)).toBe("redirected");
    // Pons points the record back.
    await onPons("setCreatorFeeRecipient", [token, router]);
    expect(await reader.getRecipientStatus(token)).toBe("active");
  });

  it("reads the treasury before the rescue mark: a coin with both is deployed, not rescued", async () => {
    const from = (await blockNumber()) + 1n;
    const launch = await creator.launchWithTreasury(COIN, 500, { creatorBps: 1_000 });
    const to = await blockNumber();
    // The Pons owner moves the coin to another of the creator's predicted routers, and the creator
    // rescues under that salt to take the fees credited there. The factory then shows both.
    const salt = keccak256(toHex("second router"));
    const [, second] = await predicted(salt, 500, 1_000);
    await onPons("setCreatorFeeRecipient", [launch.token, second]);
    expect(await reader.getRecipientStatus(launch.token)).toBe("redirected");
    const rescued = await creator.rescue(launch.token, salt);
    expect(rescued).toMatchObject({ factory, feeRouter: second });
    expect(await env.publicClient.readContract({ address: factory, abi: ufgFactoryAbi, functionName: "rescued", args: [launch.token] })).toBe(true);

    expect(await reader.isRescued(launch.token)).toBe(false);
    expect(await reader.getRegistration(launch.token)).toMatchObject({ treasury: launch.treasury, feeRouter: launch.feeRouter });
    expect((await reader.getTreasury(launch.token))?.treasury).toBe(launch.treasury);
    const [scanned] = await reader.findLaunches(from, to);
    expect(scanned).toMatchObject({ token: launch.token, status: "deployed" });
    expect(scanned.plan).toBeNull();
    expect(await reader.planDeploy(launch.launchTxHash)).toMatchObject({ action: "skip", code: "ALREADY_DEPLOYED" });
    // The rescue handed the recipient role to the creator: still a redirect, as seen from the treasury.
    expect(await reader.getRecipientStatus(launch.token)).toBe("redirected");
  });
});
