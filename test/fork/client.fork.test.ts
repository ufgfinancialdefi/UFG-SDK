import {
  type Address, type Hex, type PublicClient,
  createPublicClient, custom, encodeAbiParameters, getAddress, keccak256, numberToHex, parseAbi, parseEther, zeroAddress,
} from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type CoinParams, type UfgClient, ADDRESSES, PONS_REFERENCE, createUfgClient, ponsLaunchAbi, predictTreasury, readFactoryConfig,
  ufgLaunchFeeRouterAbi, ufgLaunchTreasuryAbi,
} from "../../src/index.js";
import { type Anvil, deploy, fixtures, rejectsWith, startAnvil } from "../helpers.js";

// The SDK against the real Pons V3 stack on a local anvil fork of Robinhood Chain. Nothing is sent
// to the chain. Most tests deploy their own UFGFactoryV3 on the fork and pass its address in the
// client options, so they do not depend on the live one's state; they cover the redirect and the
// rescue. The test "deployed factory: ..." uses the deployed factory and the real revenue splitter,
// through the SDK's default addresses. Every launch uses the random salt the SDK makes: a fixed salt
// from a public default account can collide with a real Pons launch (FailedDeployment).
// Run with: npm run test:fork  (ROBINHOOD_FORK_RPC_URL and ROBINHOOD_FORK_BLOCK override the defaults)
const RPC = process.env.ROBINHOOD_FORK_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
// The public RPC keeps only recent state, so the fork starts at the chain head, and each test re-forks there.
const FORK_BLOCK = process.env.ROBINHOOD_FORK_BLOCK ? BigInt(process.env.ROBINHOOD_FORK_BLOCK) : undefined;
const PONS = ADDRESSES[4663].ponsFactory;
// The deployed factory, the block of its deployment and the revenue splitter proxy it pays.
const LIVE_FACTORY = "0x1Ca41a3a68A7E0B2cB5b7B4D03217CE2Acbe60C0" as Address;
const LIVE_FACTORY_BLOCK = 136_729_488n;
const LIVE_SPLITTER = "0x267c89e07C5eF503C0B6CC1fa9bd0437f521fB06" as Address;
// USDG on Robinhood Chain, an ERC-20 quote asset Pons V3 accepts.
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address;
const COIN: CoinParams = { name: "SDK Fork Coin", symbol: "SDKFORK", creatorTaxBps: 100 };
// UFG's share of volume, in bps.
const PLATFORM_VOLUME_BPS = 5;
const MIN_SQRT_PRICE = 4295128739n;
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
// The storage location of the balances mapping in OpenZeppelin's upgradeable ERC-20 (ERC-7201).
const OZ_ERC20_STORAGE = BigInt("0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00");

const hookAbi = parseAbi([
  "function feeSweepOperator() view returns (address)",
  "function sweepPoolFees(bytes32 poolId, uint256 minBuybackTokensOut)",
  "function pendingFees(bytes32 poolId, address quote) view returns (uint256)",
  "function pendingCreatorTax(bytes32 poolId, address quote) view returns (uint256)",
]);
const ponsAdminAbi = parseAbi([
  "function owner() view returns (address)",
  "function poolManager() view returns (address)",
  "function setCreatorFeeRecipient(address token, address newRecipient)",
  "function approvedPairTokens(address) view returns (bool)",
]);
const escrowAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function balanceOfToken(address, address) view returns (uint256)",
]);
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function approve(address, uint256) returns (bool)",
]);
const swapAbi = fixtures.PoolSwapTest.abi;

describe("UFG SDK on the live Pons V3 fork", { timeout: 600_000 }, () => {
  let env: Anvil;
  let publicClient: PublicClient;
  let factory: Address;
  let splitter: Address;
  let creator: UfgClient;
  let buyer: UfgClient;
  let keeper: UfgClient;
  let reader: UfgClient;
  const address = (i: number) => env.wallets[i].account!.address;

  beforeAll(async () => {
    env = await startAnvil({ forkUrl: RPC, forkBlock: FORK_BLOCK });
    // The public RPC does not trace. This client refuses to trace, as the live chain does.
    const transport = env.publicClient.transport;
    publicClient = createPublicClient({ chain: env.chain, pollingInterval: 50, transport: custom({
      request: async ({ method, params }) => {
        if (method.startsWith("debug_")) throw new Error(`${method} is not available`);
        return transport.request({ method, params });
      },
    }) }) as PublicClient;
  }, 300_000);

  // A fresh fork at the chain head for each test, with its own factory. The SDK takes the Pons
  // factory from its defaults, and the UFG factory from the options.
  beforeEach(async () => {
    if (!FORK_BLOCK) await env.refork();
    splitter = await deploy(env, "MockUFGRevenueReceiverV3");
    factory = getAddress(await deploy(env, "UFGFactoryV3", [PONS, splitter, PLATFORM_VOLUME_BPS]));
    const addresses = { ufgFactory: factory };
    const client = (i: number) => createUfgClient({ publicClient, walletClient: env.wallets[i], addresses });
    [creator, buyer, keeper] = [client(0), client(1), client(2)];
    reader = createUfgClient({ publicClient, addresses });
  }, 300_000);

  afterAll(() => env?.stop());
  // The public RPC sometimes stalls the fork. On a failure, show what anvil holds, to tell a stall from an SDK bug.
  afterEach(async (ctx) => {
    if (ctx.task.result?.state !== "fail") return;
    console.log("txpool", JSON.stringify(await env.rpc("txpool_inspect")), "latest block", BigInt(await env.rpc("eth_blockNumber") as string));
  });

  const blockNumber = async () => BigInt(await env.rpc("eth_blockNumber") as string);

  async function send(to: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[], from: number | Address = 1, value?: bigint) {
    const wallet = typeof from === "number" ? env.wallets[from] : await env.walletFor(from);
    const hash = await wallet.writeContract({ address: to, abi, functionName, args, value, gas: 5_000_000n,
      account: wallet.account!, chain: env.chain } as Parameters<typeof wallet.writeContract>[0]);
    const receipt = await env.publicClient.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    return receipt;
  }

  async function advance(seconds: number | bigint) {
    await env.rpc("evm_increaseTime", [Number(seconds)]);
    await env.rpc("evm_mine");
  }
  /** Moves past Pons's snipe-tax window. A buy right after launch pays a large tax. */
  const afterSnipeWindow = () => advance(60);

  const balanceOf = (token: Address, who: Address) => env.publicClient.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [who] });
  const ponsRecord = (token: Address) => env.publicClient.readContract({ address: PONS, abi: ponsLaunchAbi, functionName: "getLaunchedToken", args: [token] });

  /**
   * Gives `to` a balance of `amount` of a real ERC-20 on the fork by writing the balance slot.
   * It tries the OpenZeppelin upgradeable slot and the plain mapping slots, and keeps the first
   * write that `balanceOf` confirms.
   */
  async function giveToken(token: Address, to: Address, amount: bigint) {
    for (const base of [OZ_ERC20_STORAGE, ...Array.from({ length: 64 }, (_, i) => BigInt(i))]) {
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, base]));
      const before = await env.publicClient.getStorageAt({ address: token, slot });
      await env.rpc("anvil_setStorageAt", [token, slot, numberToHex(amount, { size: 32 })]);
      if (await balanceOf(token, to) === amount) return;
      await env.rpc("anvil_setStorageAt", [token, slot, before ?? numberToHex(0n, { size: 32 })]);
    }
    throw new Error(`no balance slot found for ${token}`);
  }

  /** The coin's Uniswap v4 pool on its Pons hook, and a test swap router for it. */
  async function pool(token: Address) {
    const record = await ponsRecord(token);
    const hook = await env.publicClient.readContract({ address: PONS, abi: ponsLaunchAbi, functionName: "hookOf", args: [token] });
    const quote = record.pairToken;
    const quoteIsCurrency0 = BigInt(quote) < BigInt(token);
    const [currency0, currency1] = quoteIsCurrency0 ? [quote, token] : [token, quote];
    const key = { currency0, currency1, fee: record.poolFee, tickSpacing: record.tickSpacing, hooks: hook };
    const poolId = keccak256(encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
    const poolManager = await env.publicClient.readContract({ address: PONS, abi: ponsAdminAbi, functionName: "poolManager" });
    const swapRouter = await deploy(env, "PoolSwapTest", [poolManager]);
    return { key, poolId, swapRouter, hook, quote, quoteIsCurrency0 };
  }
  type Pool = Awaited<ReturnType<typeof pool>>;

  /** One exact-input swap from the buyer: `quoteIn` of the quote asset for coins, or `coinsIn` coins for the quote asset. */
  async function swap(p: Pool, direction: "buy" | "sell", amountIn: bigint) {
    const zeroForOne = direction === "buy" ? p.quoteIsCurrency0 : !p.quoteIsCurrency0;
    const limit = zeroForOne ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n;
    const native = direction === "buy" && p.quote === zeroAddress;
    return send(p.swapRouter, swapAbi, "swap", [p.key, { zeroForOne, amountSpecified: -amountIn, sqrtPriceLimitX96: limit },
      { takeClaims: false, settleUsingBurn: false }, "0x"], 1, native ? amountIn : undefined);
  }

  /** The buyer buys with `quoteIn`, then sells half the coins back. Returns the quote volume of both legs. */
  async function roundTrip(p: Pool, token: Address, quoteIn: bigint) {
    const quoteBalance = async () => p.quote === zeroAddress ? env.publicClient.getBalance({ address: address(1) }) : balanceOf(p.quote, address(1));
    if (p.quote !== zeroAddress) await send(p.quote, erc20, "approve", [p.swapRouter, quoteIn]);
    await swap(p, "buy", quoteIn);
    const coins = await balanceOf(token, address(1));
    expect(coins > 0n).toBe(true);
    const sold = coins / 2n;
    await send(token, erc20, "approve", [p.swapRouter, sold]);
    const before = await quoteBalance();
    const receipt = await swap(p, "sell", sold);
    const gas = p.quote === zeroAddress ? receipt.gasUsed * receipt.effectiveGasPrice : 0n;
    const quoteOut = await quoteBalance() - before + gas;
    expect(quoteOut > 0n).toBe(true);
    return { volume: quoteIn + quoteOut, coinsLeft: coins - sold };
  }

  /** Sweeps a pool's pending fees into the escrow, as Pons's sweep relay. Only the relay can. */
  async function sweepAsRelay(p: Pool) {
    const relay = await env.publicClient.readContract({ address: p.hook, abi: hookAbi, functionName: "feeSweepOperator" });
    await send(p.hook, hookAbi, "sweepPoolFees", [p.poolId, 0n], relay);
  }

  /** Sends a prepared launch without deploying its treasury, as a creator whose site stopped after the launch would. */
  async function launchOnly(exitFeeBps: number, creatorBps: number, change: { buybackEnabled?: boolean; hook?: Address } = {}) {
    const prepared = (await creator.prepareLaunch(COIN, exitFeeBps, { creatorBps }));
    const [params, ...rest] = prepared.request.args;
    const changed = { ...params, buybackEnabled: change.buybackEnabled ?? false };
    const receipt = await send(PONS, ponsLaunchAbi, "launchTokenInstant", change.hook ? [changed, ...rest, change.hook] : [changed, ...rest],
      0, prepared.request.value);
    return { prepared, hash: receipt.transactionHash as Hex };
  }

  it("uses the deployed factory by default, and reads the wiring of a factory on the fork", async () => {
    const byDefault = createUfgClient({ publicClient });
    expect(byDefault.addresses).toEqual({ ponsFactory: PONS, ufgFactory: LIVE_FACTORY });
    // The other tests pass their own factory, which replaces only that address.
    expect(reader.addresses).toEqual({ ponsFactory: PONS, ufgFactory: factory });

    const config = await readFactoryConfig(env.publicClient, factory);
    expect(config).toEqual({ factory, localPrediction: true, ponsFactory: PONS, splitter: getAddress(splitter),
      ponsHook: PONS_REFERENCE.defaultHook, ponsEscrow: PONS_REFERENCE.feeEscrow });
    // The checks a launch needs pass against live Pons.
    expect(await reader.checkLaunchCompatibility()).toEqual({ ponsHook: PONS_REFERENCE.defaultHook, ponsEscrow: PONS_REFERENCE.feeEscrow });
    const delay = await reader.getRedirectDelay();
    console.log(`      Pons creatorFeeRedirectDelay: ${delay} s`);
    expect(delay >= 0n).toBe(true);
  });

  it("launches an ETH coin, deploys, trades in the pool, sweeps as the relay, collects, releases and redeems", async () => {
    const from = (await blockNumber()) + 1n;
    const launch = await creator.launchWithTreasury(COIN, 200, { creatorBps: 4_000 });
    const to = await blockNumber();
    expect(launch).toMatchObject({ factory, creator: address(0), exitFeeBps: 200, creatorBps: 4_000 });
    expect("curve" in launch).toBe(false);
    const record = await ponsRecord(launch.token);
    expect(record).toMatchObject({ deployer: address(0), creatorFeeRecipient: launch.feeRouter, buybackEnabled: false, pairToken: zeroAddress,
      curve: zeroAddress, phase: 2, exists: true });
    expect(await reader.getRegistration(launch.token)).toEqual(
      { creator: address(0), treasury: launch.treasury, feeRouter: launch.feeRouter, factory });
    expect(await reader.findTreasuries(from, to)).toEqual([{
      token: launch.token, creator: address(0), treasury: launch.treasury, feeRouter: launch.feeRouter, factory,
      salt: launch.salt, exitFeeBps: 200, creatorBps: 4_000, blockNumber: to, txHash: launch.deployTxHash }]);
    expect(await reader.getRecipientStatus(launch.token)).toBe("active");
    // The treasury has a zero locker, at the address the SDK predicts with one, and every coin counts.
    expect(await env.publicClient.readContract({ address: launch.treasury, abi: ufgLaunchTreasuryAbi, functionName: "LOCKER" })).toBe(zeroAddress);
    expect(predictTreasury(await readFactoryConfig(env.publicClient, factory), address(0), launch.salt, 200, 4_000)).toBe(launch.treasury);
    const supply = await env.publicClient.readContract({ address: launch.token, abi: erc20, functionName: "totalSupply" });
    const idle = (await reader.getTreasury(launch.token))!;
    expect(idle).toMatchObject({ quote: zeroAddress, reserve: 0n, claimable: 0n, effectiveSupply: supply, exitFeeBps: 200, creatorBps: 4_000 });
    // The fraction comes from the live policy: 5 bps of volume over the creator's rate.
    const policy = await env.publicClient.readContract({ address: PONS, abi: ponsLaunchAbi, functionName: "getLaunchFeePolicy", args: [launch.token] });
    const denominator = BigInt(policy.hookFeeBps) * (10_000n - BigInt(policy.protocolFeeShareBps)) + 100n * 10_000n;
    const fraction = await Promise.all((["platformFeeNumerator", "platformFeeDenominator"] as const).map((functionName) =>
      env.publicClient.readContract({ address: launch.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName })));
    expect(fraction).toEqual([50_000n, denominator]);

    // A buy and a sell in the real pool. Only the relay can sweep the fees into the escrow.
    await afterSnipeWindow();
    const p = await pool(launch.token);
    const { volume, coinsLeft } = await roundTrip(p, launch.token, parseEther("1"));
    expect((await reader.getTreasury(launch.token))!.claimable).toBe(0n);
    await sweepAsRelay(p);
    const credit = await env.publicClient.readContract({ address: PONS_REFERENCE.feeEscrow, abi: escrowAbi, functionName: "balanceOf", args: [launch.feeRouter] });
    console.log(`      volume ${volume} wei, router credit ${credit} (${Number(credit * 1_000_000n / volume) / 10_000}% of volume)`);
    // The creator side gets the hook fee less Pons's share, plus the 1% creator tax: near 1.7% of the volume.
    expect(credit >= volume * 160n / 10_000n && credit <= volume * 180n / 10_000n).toBe(true);
    const platform = credit * 50_000n / denominator;
    const share = (credit - platform) * 4_000n / 10_000n;
    // UFG's part is 5 bps of volume, within the same band.
    expect(platform * 10_000n >= volume * 5n * 160n / 170n && platform * 10_000n <= volume * 5n * 180n / 170n).toBe(true);
    const state = (await reader.getTreasury(launch.token))!;
    expect(state.claimable).toBe(credit - platform - share);
    expect(await reader.getCollectable(launch.token)).toMatchObject({ claimable: credit - platform - share, pendingPlatformFees: 0n, creatorOwed: 0n });

    // The keeper collects and releases the creator share; anyone releases UFG's slice.
    const before = await env.publicClient.getBalance({ address: address(0) });
    const kept = await keeper.collectAndRelease(launch.token);
    expect(kept.collect).toMatchObject({ claimed: credit - platform - share, platformFee: platform, creatorCredited: share, feeClaimFailed: false });
    expect(kept.release?.released).toBe(share);
    expect(await env.publicClient.getBalance({ address: address(0) }) - before).toBe(share);
    expect(await reader.getCreatorShare(launch.token)).toEqual({ creator: address(0), creatorBps: 4_000, creatorOwed: 0n, totalCreatorFees: share });
    expect((await keeper.releasePlatformFees(launch.token)).released).toBe(platform);
    expect(await env.publicClient.readContract({ address: splitter, abi: fixtures.MockUFGRevenueReceiverV3.abi, functionName: "received" })).toBe(platform);

    // A holder redeems the coins left for ETH.
    const quote = await reader.quoteRedeem(launch.token, coinsLeft);
    expect(quote).toBe(coinsLeft * (credit - platform - share) / supply * 9_800n / 10_000n);
    const result = await buyer.redeem(launch.token, coinsLeft, 100);
    expect(result).toMatchObject({ paid: quote, feeClaimFailed: false });
    expect(await balanceOf(launch.token, address(1))).toBe(0n);
  });

  it("launches with a dev buy in ETH: the value is the launch fee plus the dev buy", async () => {
    const launchFee = await env.publicClient.readContract({ address: PONS, abi: ponsLaunchAbi, functionName: "launchFee" });
    const devBuyQuote = parseEther("0.01");
    const prepared = (await creator.prepareLaunch({ ...COIN, devBuyQuote }, 500));
    expect(prepared.request.value).toBe(launchFee + devBuyQuote);
    expect(prepared.approval).toBeUndefined();

    const launch = await creator.launchWithTreasury({ ...COIN, devBuyQuote }, 500);
    expect(launch.factory).toBe(factory);
    const bought = await balanceOf(launch.token, address(0));
    console.log(`      dev buy of ${devBuyQuote} wei returned ${bought} coins`);
    expect(bought > 0n).toBe(true);
    const sent = await env.publicClient.getTransaction({ hash: launch.launchTxHash });
    expect(sent.value).toBe(launchFee + devBuyQuote);
    expect(await reader.getRecipientStatus(launch.token)).toBe("active");
  });

  it("launches a coin quoted in USDG with a dev buy, trades it, and collects and redeems in USDG", async () => {
    expect(await env.publicClient.readContract({ address: PONS, abi: ponsAdminAbi, functionName: "approvedPairTokens", args: [USDG] })).toBe(true);
    const unit = 10n ** BigInt(await env.publicClient.readContract({ address: USDG, abi: erc20, functionName: "decimals" }));
    const launchFee = await env.publicClient.readContract({ address: PONS, abi: ponsLaunchAbi, functionName: "launchFee" });
    const devBuyQuote = 5n * unit;
    await giveToken(USDG, address(0), devBuyQuote);

    // A token quote: the value is the launch fee alone, and the SDK approves the Pons factory for the dev buy first.
    const launch = await creator.launchWithTreasury({ ...COIN, pairToken: USDG, devBuyQuote }, 1_000, { creatorBps: 4_000 });
    expect(launch.approveTxHash).toBeDefined();
    expect((await env.publicClient.getTransaction({ hash: launch.launchTxHash })).value).toBe(launchFee);
    expect(await balanceOf(USDG, address(0))).toBe(0n);
    expect(await balanceOf(launch.token, address(0)) > 0n).toBe(true);
    const idle = (await reader.getTreasury(launch.token))!;
    expect(idle).toMatchObject({ quote: USDG, exitFeeBps: 1_000, creatorBps: 4_000 });
    expect(await reader.getRecipientStatus(launch.token)).toBe("active");

    // A buy with 500 USDG and a sale of half the coins, then a sweep. The escrow credits the router in USDG.
    await afterSnipeWindow();
    const p = await pool(launch.token);
    await giveToken(USDG, address(1), 500n * unit);
    const { coinsLeft } = await roundTrip(p, launch.token, 500n * unit);
    await sweepAsRelay(p);
    const credit = await env.publicClient.readContract({ address: PONS_REFERENCE.feeEscrow, abi: escrowAbi, functionName: "balanceOfToken", args: [launch.feeRouter, USDG] });
    expect(credit > 0n).toBe(true);
    expect(await env.publicClient.readContract({ address: PONS_REFERENCE.feeEscrow, abi: escrowAbi, functionName: "balanceOf", args: [launch.feeRouter] })).toBe(0n);
    const denominator = await env.publicClient.readContract({ address: launch.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "platformFeeDenominator" });
    const platform = credit * 50_000n / denominator;
    const share = (credit - platform) * 4_000n / 10_000n;
    expect((await reader.getTreasury(launch.token))!.claimable).toBe(credit - platform - share);

    const collected = await keeper.collect(launch.token);
    expect(collected).toMatchObject({ claimed: credit - platform - share, platformFee: platform, creatorCredited: share });
    expect(await balanceOf(USDG, launch.treasury)).toBe(credit - platform - share);
    expect((await keeper.releaseCreatorFees(launch.token)).released).toBe(share);
    expect(await balanceOf(USDG, address(0))).toBe(share);
    expect((await keeper.releasePlatformFees(launch.token)).released).toBe(platform);
    expect(await balanceOf(USDG, splitter)).toBe(platform);

    const to = address(2);
    const before = await balanceOf(USDG, to);
    const quote = await reader.quoteRedeem(launch.token, coinsLeft);
    expect(quote > 0n).toBe(true);
    const result = await buyer.redeem(launch.token, coinsLeft, 100, { to });
    expect(result.paid).toBe(quote);
    expect(await balanceOf(USDG, to) - before).toBe(quote);
  });

  it("keeper fallback: finds a missed launch of either overload, shows how long it waits, and deploys it", async () => {
    const from = (await blockNumber()) + 1n;
    const five = await launchOnly(1_330, 4_700);
    // The six-argument overload names the hook: here Pons's default hook, which the factory accepts.
    const six = await launchOnly(500, 3_000, { hook: PONS_REFERENCE.defaultHook });
    const to = await blockNumber();

    const facts = (await reader.readLaunch(five.hash))!;
    expect(facts).toMatchObject({ entrypoint: "launchTokenInstant", salt: five.prepared.salt, recipient: five.prepared.feeRouter,
      creator: address(0), buybackEnabled: false });
    expect((await reader.readLaunch(six.hash))!).toMatchObject({ salt: six.prepared.salt, hook: PONS_REFERENCE.defaultHook });
    expect(await reader.getRecipientStatus(facts.token)).toBe("pending");
    expect(await reader.planDeploy(five.hash)).toMatchObject({ action: "deploy", factory, exitFeeBps: 1_330, creatorBps: 4_700,
      treasury: five.prepared.treasury, feeRouter: five.prepared.feeRouter });

    // The scan reads the real factory's TokenLaunchedInstant events. Other people's launches are left out.
    const delay = await reader.getRedirectDelay();
    const mine = (await reader.findLaunches(from, to)).filter((launch) => launch.creator === address(0));
    expect(mine.map((launch) => [launch.txHash, launch.status])).toEqual([[five.hash, "waiting"], [six.hash, "waiting"]]);
    for (const launch of mine) {
      expect(launch.redirectDelay).toBe(delay);
      expect(launch.overdue).toBe(launch.waitedSeconds! >= delay);
    }
    expect(mine[0].plan).toMatchObject({ action: "deploy", exitFeeBps: 1_330, creatorBps: 4_700 });
    expect(mine[1].plan).toMatchObject({ action: "deploy", exitFeeBps: 500, creatorBps: 3_000 });

    const deployed = await keeper.deployFor(five.hash);
    expect(deployed).toMatchObject({ factory, token: facts.token, treasury: five.prepared.treasury, exitFeeBps: 1_330, creatorBps: 4_700 });
    expect(await reader.getRecipientStatus(facts.token)).toBe("active");

    // The other launch waits past Pons's redirect delay: the scan says so, and the keeper can still deploy it.
    await advance(delay + 1n);
    const late = (await reader.findLaunches(from, to, { creator: address(0) }));
    expect(late.map((launch) => [launch.status, launch.overdue])).toEqual([["deployed", undefined], ["waiting", true]]);
    expect(late[1].waitedSeconds! > delay).toBe(true);
    expect((await keeper.deployFor(six.hash)).treasury).toBe(six.prepared.treasury);
    await rejectsWith(keeper.deployFor(six.hash), "ALREADY_DEPLOYED");
  });

  it("after a real owner redirect: the status turns redirected, and the credited fees still reach the treasury", async () => {
    const launch = await creator.launchWithTreasury(COIN, 200);
    await afterSnipeWindow();
    const p = await pool(launch.token);
    await roundTrip(p, launch.token, parseEther("0.5"));
    await sweepAsRelay(p);
    const credited = (await reader.getTreasury(launch.token))!.claimable;
    expect(credited > 0n).toBe(true);
    expect(await reader.getRecipientStatus(launch.token)).toBe("active");

    // More trades, not yet swept. Then the Pons owner redirects, which it can do after the delay.
    await roundTrip(p, launch.token, parseEther("0.5"));
    await advance(await reader.getRedirectDelay() + 1n);
    const owner = await env.publicClient.readContract({ address: PONS, abi: ponsAdminAbi, functionName: "owner" });
    await send(PONS, ponsAdminAbi, "setCreatorFeeRecipient", [launch.token, address(2)], owner);
    expect(await env.publicClient.readContract({ address: launch.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "isRecipient" })).toBe(false);
    expect(await reader.getRecipientStatus(launch.token)).toBe("redirected");

    // The unswept fees follow the new recipient. What was credited stays with the router, and the treasury collects it.
    await sweepAsRelay(p);
    expect(await env.publicClient.readContract({ address: PONS_REFERENCE.feeEscrow, abi: escrowAbi, functionName: "balanceOf", args: [address(2)] }) > 0n).toBe(true);
    const state = (await reader.getTreasury(launch.token))!;
    expect(state.claimable).toBe(credited);
    expect((await keeper.collect(launch.token)).claimed).toBe(credited);
    expect((await reader.getTreasury(launch.token))!.reserve).toBe(credited);
    // The registration and the redemptions do not change.
    expect(await reader.getRegistration(launch.token)).toMatchObject({ treasury: launch.treasury, factory });
    const held = await balanceOf(launch.token, address(1));
    expect((await buyer.redeem(launch.token, held, 100)).paid > 0n).toBe(true);
  });

  it("deployed factory: launches, trades, collects, releases and redeems through the default addresses, and the keeper deploys a missed launch", async () => {
    // No address override: the SDK's own ADDRESSES, so this checks the deployed factory at 0x1Ca4…60C0,
    // the router and treasury code synced from the build that deployed it, and the real revenue splitter.
    expect(await blockNumber() > LIVE_FACTORY_BLOCK).toBe(true);
    const live = (i?: number) => createUfgClient({ publicClient, walletClient: i === undefined ? undefined : env.wallets[i] });
    const [creatorLive, buyerLive, keeperLive, readerLive] = [live(0), live(1), live(2), live()];
    expect(readerLive.addresses.ufgFactory).toBe(LIVE_FACTORY);
    const config = await readFactoryConfig(env.publicClient, LIVE_FACTORY);
    expect(config).toMatchObject({ localPrediction: true, ponsFactory: PONS, splitter: LIVE_SPLITTER,
      ponsHook: PONS_REFERENCE.defaultHook, ponsEscrow: PONS_REFERENCE.feeEscrow });
    expect(await readerLive.checkLaunchCompatibility()).toEqual({ ponsHook: PONS_REFERENCE.defaultHook, ponsEscrow: PONS_REFERENCE.feeEscrow });

    const launch = await creatorLive.launchWithTreasury(COIN, 250, { creatorBps: 4_000 });
    expect(launch).toMatchObject({ factory: LIVE_FACTORY, creator: address(0), exitFeeBps: 250, creatorBps: 4_000 });
    expect("curve" in launch).toBe(false);
    // The addresses are the ones the SDK predicts from the synced creation codes.
    expect(predictTreasury(config, address(0), launch.salt, 250, 4_000)).toBe(launch.treasury);
    expect(await readerLive.getRegistration(launch.token)).toEqual(
      { creator: address(0), treasury: launch.treasury, feeRouter: launch.feeRouter, factory: LIVE_FACTORY });
    expect(await readerLive.getRecipientStatus(launch.token)).toBe("active");
    expect(await env.publicClient.readContract({ address: launch.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "SPLITTER" })).toBe(LIVE_SPLITTER);

    // A buy and a sell in the real pool, and a sweep as the relay.
    await afterSnipeWindow();
    const p = await pool(launch.token);
    const { volume, coinsLeft } = await roundTrip(p, launch.token, parseEther("1"));
    await sweepAsRelay(p);
    const credit = await env.publicClient.readContract({ address: PONS_REFERENCE.feeEscrow, abi: escrowAbi, functionName: "balanceOf", args: [launch.feeRouter] });
    expect(credit >= volume * 160n / 10_000n && credit <= volume * 180n / 10_000n).toBe(true);
    const denominator = await env.publicClient.readContract({ address: launch.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "platformFeeDenominator" });
    const platform = credit * 50_000n / denominator;
    const share = (credit - platform) * 4_000n / 10_000n;
    // The deployed factory takes 5 bps of volume.
    expect(platform * 10_000n >= volume * 5n * 160n / 170n && platform * 10_000n <= volume * 5n * 180n / 170n).toBe(true);
    expect((await readerLive.getTreasury(launch.token))!).toMatchObject({ factory: LIVE_FACTORY, reserve: 0n, claimable: credit - platform - share });

    // Collect, pay the creator, and release UFG's slice to the real splitter.
    const before = await env.publicClient.getBalance({ address: address(0) });
    const kept = await keeperLive.collectAndRelease(launch.token);
    expect(kept.collect).toMatchObject({ claimed: credit - platform - share, platformFee: platform, creatorCredited: share, feeClaimFailed: false });
    expect(kept.release?.released).toBe(share);
    expect(await env.publicClient.getBalance({ address: address(0) }) - before).toBe(share);
    const splitterBefore = await env.publicClient.getBalance({ address: LIVE_SPLITTER });
    expect((await keeperLive.releasePlatformFees(launch.token)).released).toBe(platform);
    expect(await env.publicClient.getBalance({ address: LIVE_SPLITTER }) - splitterBefore).toBe(platform);
    expect(await readerLive.getTreasury(launch.token)).toMatchObject({ reserve: credit - platform - share, claimable: 0n, creatorOwed: 0n });

    // A holder redeems.
    const quote = await readerLive.quoteRedeem(launch.token, coinsLeft);
    expect(quote > 0n).toBe(true);
    expect((await buyerLive.redeem(launch.token, coinsLeft, 100))).toMatchObject({ paid: quote, feeClaimFailed: false });
    expect(await readerLive.getRecipientStatus(launch.token)).toBe("active");

    // The keeper path on the deployed factory: a launch without a treasury is found, planned and deployed.
    const from = (await blockNumber()) + 1n;
    const prepared = (await creatorLive.prepareLaunch(COIN, 1_330, { creatorBps: 4_700 }));
    expect(prepared.factory).toBe(LIVE_FACTORY);
    const missed = await send(PONS, ponsLaunchAbi, "launchTokenInstant", prepared.request.args, 0, prepared.request.value);
    const hash = missed.transactionHash as Hex;
    const to = await blockNumber();
    const [waiting] = await readerLive.findLaunches(from, to, { creator: address(0) });
    expect(waiting).toMatchObject({ txHash: hash, status: "waiting", overdue: false });
    expect(await readerLive.getRecipientStatus(waiting.token)).toBe("pending");
    expect(await keeperLive.planDeploy(hash)).toMatchObject({ action: "deploy", factory: LIVE_FACTORY, exitFeeBps: 1_330, creatorBps: 4_700,
      treasury: prepared.treasury, feeRouter: prepared.feeRouter });
    const deployed = await keeperLive.deployFor(hash);
    expect(deployed).toMatchObject({ factory: LIVE_FACTORY, treasury: prepared.treasury, feeRouter: prepared.feeRouter });
    expect(await readerLive.getRecipientStatus(waiting.token)).toBe("active");
    // Both treasuries are in the deployed factory's own events on the fork.
    const treasuries = (await readerLive.findTreasuries(LIVE_FACTORY_BLOCK, to + 1n)).filter((t) => t.factory === LIVE_FACTORY && t.creator === address(0));
    expect(treasuries.map((t) => [t.token, t.exitFeeBps, t.creatorBps])).toEqual([[launch.token, 250, 4_000], [waiting.token, 1_330, 4_700]]);
  });

  it("refuses a launch with buyback on, and lets only the creator rescue it on real Pons", async () => {
    const { prepared, hash } = await launchOnly(200, 0, { buybackEnabled: true });
    const facts = (await reader.readLaunch(hash))!;
    expect(facts.buybackEnabled).toBe(true);
    expect(await reader.planDeploy(hash)).toMatchObject({ action: "skip", code: "BUYBACK_ON" });
    await rejectsWith(keeper.deployFor(hash), "BUYBACK_ON");
    expect(await reader.isRescued(facts.token)).toBe(false);
    expect(await reader.getRecipientStatus(facts.token)).toBe("pending");

    await rejectsWith(keeper.rescue(facts.token, prepared.salt), "NOT_CREATOR");
    const rescued = await creator.rescue(facts.token, prepared.salt);
    expect(rescued).toMatchObject({ factory, exitFeeBps: 200, creatorBps: 0, feeRouter: prepared.feeRouter });
    // The router handed the recipient role back to the creator through Pons's own transfer.
    expect((await ponsRecord(facts.token)).creatorFeeRecipient).toBe(address(0));
    expect(await env.publicClient.readContract({ address: prepared.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "rescueTo" })).toBe(address(0));
    expect(await reader.isRescued(facts.token)).toBe(true);
    expect(await reader.getRecipientStatus(facts.token)).toBe("rescued");
    expect(await reader.getRegistration(facts.token)).toBeNull();
    await rejectsWith(keeper.deployFor(hash), "BUYBACK_ON");
  });
});
