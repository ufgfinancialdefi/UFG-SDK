import {
  type Address, type Hex, type Log, type PublicClient, type TransactionReceipt, type WalletClient,
  encodeFunctionData, erc20Abi, isAddressEqual, parseEventLogs, zeroAddress,
} from "viem";
import { ponsLaunchAbi } from "./abis/pons.js";
import { ufgFactoryAbi, ufgLaunchFeeRouterAbi, ufgLaunchTreasuryAbi } from "./abis/ufg.js";
import { ADDRESSES, robinhoodChain, type UfgAddresses } from "./addresses.js";
import { UfgError } from "./errors.js";
import { type FactoryConfig, findTerms, readFactoryConfig } from "./predict.js";
import { checkCreatorShare, checkExitFee, checkSlippage, decodeLaunchCalldata, findSaltCandidates, randomSalt } from "./salt.js";
import { type Call, createSender, firstLine, revertName } from "./tx.js";

export type Socials = { twitter: string; telegram: string; discord: string; website: string; farcaster: string };

/** What the creator types into the launch form. The SDK fills in everything the rules fix. */
export type CoinParams = {
  name: string;
  symbol: string;
  logo?: string;
  description?: string;
  socials?: Partial<Socials>;
  /** The Pons creator tax, in bps. */
  creatorTaxBps: number;
  /** The Pons launch config. Default 0. */
  launchConfigId?: bigint;
  /** The quote asset. Default native ETH. An ERC-20 such as USDG also works. */
  pairToken?: Address;
  /**
   * The amount of the quote asset the creator spends on a first buy inside the launch.
   * Default 0. For an ETH quote it is added to the launch's value. For a token quote
   * the creator must first approve the Pons factory for it.
   */
  devBuyQuote?: bigint;
  /** The fewest coins the dev buy may return. Default 0. */
  minDevBuyOut?: bigint;
};

/** An ERC-20 approval the creator sends before a launch with a dev buy in a token. */
export type LaunchApproval = {
  /** The quote token. */
  token: Address;
  /** The Pons factory. */
  spender: Address;
  amount: bigint;
  request: { address: Address; abi: typeof erc20Abi; functionName: "approve"; args: readonly [Address, bigint] };
  transaction: { from: Address; to: Address; data: Hex; value: bigint };
};

export type PreparedLaunch = {
  creator: Address;
  salt: Hex;
  exitFeeBps: number;
  /** The creator's part of the fees left after UFG's share, in bps. */
  creatorBps: number;
  /** The factory the addresses come from. `deployTreasury` must go to it. */
  factory: Address;
  treasury: Address;
  feeRouter: Address;
  /**
   * The Pons launch, ready for `walletClient.writeContract`: the five-argument
   * `launchTokenInstant`, on Pons's default hook. Send it from `creator` (rule 4).
   * Its arguments are the params, the launch config, the quote asset, `devBuyQuote` and `minDevBuyOut`.
   */
  request: {
    address: Address;
    abi: typeof ponsLaunchAbi;
    functionName: "launchTokenInstant";
    args: readonly [LaunchTokenParams, bigint, Address, bigint, bigint];
    value: bigint;
  };
  /** The launch as a raw transaction: the same call as `request`. */
  transaction: { from: Address; to: Address; data: Hex; value: bigint };
  /** Set for a dev buy in a token quote. The creator sends it before the launch, unless the allowance already covers it. */
  approval?: LaunchApproval;
};

type LaunchTokenParams = {
  name: string; symbol: string; logo: string; description: string; socials: Socials;
  creatorFeeRecipient: Address; creatorTaxBps: number; buybackEnabled: boolean; expectedEconomics: Hex; salt: Hex;
};

/** The factory's record of a coin's treasury. */
export type Registration = {
  creator: Address; treasury: Address; feeRouter: Address;
  /** The UFG factory that deployed the treasury. */
  factory: Address;
};

export type LaunchResult = Registration & {
  token: Address;
  salt: Hex;
  exitFeeBps: number;
  creatorBps: number;
  launchTxHash: Hex;
  /** Undefined when someone else, such as a keeper, deployed the treasury first. */
  deployTxHash?: Hex;
  /** Set when `launchWithTreasury` approved the Pons factory for a dev buy in a token. */
  approveTxHash?: Hex;
};

export type LaunchFacts = {
  txHash: Hex;
  /** `wrapped` when the launch went through another contract and the salt was recovered from its calldata. */
  entrypoint: "launchTokenInstant" | "wrapped";
  /** Only for a six-argument `launchTokenInstant`: the hook the launcher named. */
  hook?: Address;
  salt: Hex;
  recipient: Address;
  token: Address;
  creator: Address;
  buybackEnabled: boolean;
};

export type DeployPlan =
  | { action: "deploy"; facts: LaunchFacts; factory: Address; exitFeeBps: number; creatorBps: number; treasury: Address; feeRouter: Address }
  | { action: "skip"; facts: LaunchFacts | null; code: UfgError["code"]; reason: string };

/**
 * A Pons launch that names a UFG router, as `findLaunches` sorts it:
 * `deployed` has its treasury; `waiting` can get one now; `blocked` cannot
 * (buyback on, rescued, another hook, or the deployment would revert); `unknown`
 * was sent through another contract whose calldata does not carry the recipient,
 * so the salt cannot be recovered and only the sender can deploy it, or may be a
 * launch the SDK cannot search because its router code does not match the
 * factory (plan code `LOCAL_PREDICTION_MISMATCH`).
 */
export type LaunchStatus = "deployed" | "waiting" | "blocked" | "unknown";

export type ScannedLaunch = {
  token: Address;
  creator: Address;
  /** The current creator-fee recipient in the Pons record. */
  recipient: Address;
  pairToken: Address;
  launchConfigId: bigint;
  blockNumber: bigint;
  txHash: Hex;
  status: LaunchStatus;
  /** The factory's record, for `deployed`. */
  registration: Registration | null;
  /** What `deployFor(txHash)` would do, for `waiting` and `blocked`. */
  plan: DeployPlan | null;
  reason: string;
  /** Launches without a treasury only: the time of the launch's block, in seconds. */
  launchedAt?: bigint;
  /** Launches without a treasury only: the seconds from the launch to the latest block. */
  waitedSeconds?: bigint;
  /** Launches without a treasury only: Pons's `creatorFeeRedirectDelay()`, in seconds. Not set when it cannot be read. */
  redirectDelay?: bigint;
  /**
   * Launches without a treasury only: true when the launch has waited `redirectDelay`
   * or longer. From then on the Pons owner can redirect the coin's fees, and a redirect
   * before the treasury exists leaves the credited fees stuck. A keeper must deploy a
   * `waiting` treasury before this turns true, and alert when it is true. Not set when the
   * delay cannot be read: treat that as an alert too.
   */
  overdue?: boolean;
};

/**
 * Whether Pons still pays a coin's creator fees to its UFG router:
 * `pending`: a UFG launch that has no treasury yet;
 * `active`: a valid Pons record for the token names the registered UFG router;
 * `redirected`: a valid Pons record for the token names another recipient;
 * `rescued`: the creator rescued the coin, and it has no treasury;
 * `unknown`: anything else, such as a failed read, a missing record, a record for another
 * token, or a coin without a treasury whose launch is not shown to be a UFG launch.
 */
export type RecipientStatus = "pending" | "active" | "redirected" | "rescued" | "unknown";

/** A treasury the UFG factory deployed, from its `TreasuryDeployed` event. */
export type DeployedTreasury = Registration & {
  token: Address;
  salt: Hex;
  exitFeeBps: number;
  creatorBps: number;
  blockNumber: bigint;
  txHash: Hex;
};

export type TreasuryState = Registration & {
  token: Address;
  /** The reserve asset. The zero address is native ETH. */
  quote: Address;
  /** The reserve the treasury holds, in the quote asset. */
  reserve: bigint;
  /**
   * Fees credited in the Pons escrow, after UFG's platform fee and the creator share.
   * The next `collect` or `redeem` adds them to the reserve. Fees still in the pool are
   * not counted: only Pons's sweep relay moves them into the escrow.
   */
  claimable: bigint;
  /** Total supply minus the dead address. Coins in the pool count. */
  effectiveSupply: bigint;
  /** (reserve + claimable) per whole token, in the quote asset, scaled by 1e18. Zero when the effective supply is zero. */
  backingPerToken: bigint;
  exitFeeBps: number;
  /** The creator's part of the fees left after UFG's share, in bps. */
  creatorBps: number;
  /** Creator share booked in the router and not yet released or withdrawn. Not part of the backing. */
  creatorOwed: bigint;
};

/** A router's creator share. */
export type CreatorShare = {
  creator: Address;
  creatorBps: number;
  /** Booked by claims, waiting for `releaseCreatorFees` or `withdrawCreator`. */
  creatorOwed: bigint;
  /** Every creator share the router has booked. */
  totalCreatorFees: bigint;
};

export type UfgClientOptions = {
  publicClient: PublicClient;
  /** Needed only to send transactions. Its account is the creator, the redeemer or the keeper. */
  walletClient?: WalletClient;
  /** Overrides the addresses for the public client's chain. */
  addresses?: Partial<UfgAddresses>;
};

const ZERO_SOCIALS: Socials = { twitter: "", telegram: "", discord: "", website: "", farcaster: "" };

/**
 * The client for `UFGFactoryV3` on Pons V3. On chain 4663 the addresses are defaults;
 * on another chain, or for a factory on a fork, pass them in `addresses`.
 */
export function createUfgClient({ publicClient, walletClient, addresses }: UfgClientOptions) {
  const chainId = publicClient.chain?.id ?? robinhoodChain.id;
  const known: Partial<UfgAddresses> = ADDRESSES[chainId] ?? {};
  const ponsFactory = addresses?.ponsFactory ?? known.ponsFactory;
  const ufgFactory = addresses?.ufgFactory ?? known.ufgFactory;
  let factoryConfig: Promise<FactoryConfig> | undefined;

  /** The UFG factory. */
  function factory(): Address {
    if (!ufgFactory) throw new UfgError("NO_FACTORY", `no UFG factory address for chain ${chainId}; pass addresses.ufgFactory`);
    return ufgFactory;
  }
  /** The Pons launch factory. */
  function pons(): Address {
    if (!ponsFactory) throw new UfgError("NO_FACTORY", `no Pons factory address for chain ${chainId}; pass addresses.ponsFactory`);
    return ponsFactory;
  }
  /** The factory's wiring, read once. A read that fails is tried again on the next call. */
  function config(): Promise<FactoryConfig> {
    factoryConfig ??= readFactoryConfig(publicClient, factory()).catch((error) => { factoryConfig = undefined; throw error; });
    return factoryConfig;
  }

  function deployCall(creator: Address, salt: Hex, exitFeeBps: number, creatorBps: number, token: Address): Call {
    return { address: factory(), abi: ufgFactoryAbi, functionName: "deployTreasury", args: [creator, salt, exitFeeBps, creatorBps, token] };
  }

  /** The treasury and the router the factory predicts for these terms. */
  async function predictAddresses(creator: Address, salt: Hex, exitFeeBps: number, creatorBps: number) {
    return publicClient.readContract({ address: factory(), abi: ufgFactoryAbi, functionName: "predictAddresses", args: [creator, salt, exitFeeBps, creatorBps] });
  }

  /**
   * True when the factory has the coin's rescue mark, whatever else is true of it.
   * A caller reads the coin's registration first: see `isRescued`.
   */
  async function rescuedFlag(token: Address): Promise<boolean> {
    return publicClient.readContract({ address: factory(), abi: ufgFactoryAbi, functionName: "rescued", args: [token] });
  }

  const { account, send } = createSender(publicClient, walletClient);

  /** The Pons record of a token. `curve` is the zero address and `phase` is 2 from the first block. */
  async function ponsRecord(token: Address) {
    return publicClient.readContract({ address: pons(), abi: ponsLaunchAbi, functionName: "getLaunchedToken", args: [token] });
  }

  /**
   * The Pons record of the token a launch transaction made. Pons names the token in its
   * `TokenLaunchedInstant` event. Null unless the receipt has exactly one such event from
   * the Pons factory and Pons has a record for its token.
   */
  async function launchedToken(receipt: TransactionReceipt) {
    const events = parseEventLogs({ abi: ponsLaunchAbi, eventName: "TokenLaunchedInstant",
      logs: receipt.logs.filter((log) => isAddressEqual(log.address, pons())) });
    if (events.length !== 1) return null;
    const token = events[0].args.token;
    const record = await ponsRecord(token);
    return record.exists && isAddressEqual(record.token, token) ? record : null;
  }

  /**
   * For a site, before it offers a launch: checks that Pons still fits the factory, which
   * accepts one hook and one escrow for good. Pons's default hook must be the factory's
   * `PONS_HOOK()`, and both Pons's `feeEscrow()` and that hook's `feeEscrow()` must be the
   * factory's `PONS_ESCROW()`. It also checks that the factory was built for the configured
   * Pons factory. On a mismatch, or when a value cannot be read, it throws
   * `PONS_INCOMPATIBLE`, whose `details.check` names the value: a coin launched then could
   * never get a treasury. Turn off only the launch then; reads and redemptions do not
   * depend on it.
   */
  async function checkLaunchCompatibility(): Promise<{ ponsHook: Address; ponsEscrow: Address }> {
    const fail = (check: string, message: string, details: Record<string, unknown> = {}) =>
      new UfgError("PONS_INCOMPATIBLE", `Pons does not fit the UFG factory: ${message}`, { check, ...details });
    const ponsAddress = pons();
    let settings: FactoryConfig;
    let defaultHook: Address, factoryEscrow: Address, hookEscrow: Address;
    try {
      settings = await config();
      [defaultHook, factoryEscrow] = await Promise.all([
        publicClient.readContract({ address: ponsAddress, abi: ponsLaunchAbi, functionName: "defaultHook" }),
        publicClient.readContract({ address: ponsAddress, abi: ponsLaunchAbi, functionName: "feeEscrow" }),
      ]);
      hookEscrow = await publicClient.readContract({ address: defaultHook, abi: ponsLaunchAbi, functionName: "feeEscrow" });
    } catch (error) {
      if (error instanceof UfgError) throw error;
      throw fail("unreadable", `a value could not be read: ${firstLine(error)}`, { cause: error });
    }
    const { ponsHook, ponsEscrow } = settings;
    if (!isAddressEqual(settings.ponsFactory, ponsAddress)) {
      throw fail("ponsFactory", `the factory was built for the Pons factory ${settings.ponsFactory}, not ${ponsAddress}`, { expected: settings.ponsFactory, actual: ponsAddress });
    }
    if (!isAddressEqual(defaultHook, ponsHook)) {
      throw fail("defaultHook", `Pons's default hook is ${defaultHook}, and the factory accepts only ${ponsHook}`, { expected: ponsHook, actual: defaultHook });
    }
    if (!isAddressEqual(factoryEscrow, ponsEscrow)) {
      throw fail("factoryEscrow", `Pons's fee escrow is ${factoryEscrow}, and the factory uses ${ponsEscrow}`, { expected: ponsEscrow, actual: factoryEscrow });
    }
    if (!isAddressEqual(hookEscrow, ponsEscrow)) {
      throw fail("hookEscrow", `the hook pays the escrow ${hookEscrow}, and the factory uses ${ponsEscrow}`, { expected: ponsEscrow, actual: hookEscrow });
    }
    return { ponsHook, ponsEscrow };
  }

  // ------------------------------------------------------------ launch

  /**
   * Makes the salt and asks the factory for the router and treasury addresses.
   * Returns the Pons launch unsent, for a caller that sends it another way: the
   * five-argument `launchTokenInstant`, so the coin goes on Pons's default hook.
   * The caller must send `request` unchanged, from `creator`. The value is the launch
   * fee plus the dev buy for an ETH quote, and the launch fee alone for a token quote;
   * for a dev buy in a token it also returns the `approval` to send first. It first
   * checks that Pons still fits the factory (`PONS_INCOMPATIBLE`).
   */
  async function prepareLaunch(coin: CoinParams, exitFeeBps: number,
    options: { creator?: Address; creatorBps?: number } = {}): Promise<PreparedLaunch> {
    const creatorBps = options.creatorBps ?? 0;
    checkExitFee(exitFeeBps);
    checkCreatorShare(creatorBps);
    const devBuyQuote = coin.devBuyQuote ?? 0n;
    const minDevBuyOut = coin.minDevBuyOut ?? 0n;
    if (typeof devBuyQuote !== "bigint" || typeof minDevBuyOut !== "bigint" || devBuyQuote < 0n || minDevBuyOut < 0n) {
      throw new UfgError("BAD_DEV_BUY", "devBuyQuote and minDevBuyOut must be bigints of 0 or more");
    }
    if (devBuyQuote === 0n && minDevBuyOut !== 0n) throw new UfgError("BAD_DEV_BUY", "minDevBuyOut needs a devBuyQuote");
    const ufg = factory();
    const ponsAddress = pons();
    const creator = options.creator ?? account().address;
    const launchConfigId = coin.launchConfigId ?? 0n;
    const pairToken = coin.pairToken ?? zeroAddress;
    await checkLaunchCompatibility();
    const salt = randomSalt();
    const [allowed, [treasury, feeRouter], expectedEconomics, launchFee] = await Promise.all([
      publicClient.readContract({ address: ponsAddress, abi: ponsLaunchAbi, functionName: "canLaunch", args: [creator] }),
      predictAddresses(creator, salt, exitFeeBps, creatorBps),
      publicClient.readContract({ address: ponsAddress, abi: ponsLaunchAbi, functionName: "previewLaunchEconomics", args: [launchConfigId, pairToken] }),
      publicClient.readContract({ address: ponsAddress, abi: ponsLaunchAbi, functionName: "launchFee" }),
    ]);
    if (!allowed) throw new UfgError("CANNOT_LAUNCH", `Pons does not let ${creator} launch`);

    const params: LaunchTokenParams = {
      name: coin.name,
      symbol: coin.symbol,
      logo: coin.logo ?? "",
      description: coin.description ?? "",
      socials: { ...ZERO_SOCIALS, ...coin.socials },
      creatorFeeRecipient: feeRouter, // rule 2
      creatorTaxBps: coin.creatorTaxBps,
      buybackEnabled: false, // rule 3
      expectedEconomics,
      salt, // rule 1
    };
    const args = [params, launchConfigId, pairToken, devBuyQuote, minDevBuyOut] as const;
    const tokenQuote = !isAddressEqual(pairToken, zeroAddress);
    const value = tokenQuote ? launchFee : launchFee + devBuyQuote;
    const request = { address: ponsAddress, abi: ponsLaunchAbi, functionName: "launchTokenInstant" as const, args, value };
    const data = encodeFunctionData({ abi: ponsLaunchAbi, functionName: "launchTokenInstant", args });
    const approveArgs = [ponsAddress, devBuyQuote] as const;
    const approval: LaunchApproval | undefined = tokenQuote && devBuyQuote > 0n ? {
      token: pairToken, spender: ponsAddress, amount: devBuyQuote,
      request: { address: pairToken, abi: erc20Abi, functionName: "approve", args: approveArgs },
      transaction: { from: creator, to: pairToken, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: approveArgs }), value: 0n },
    } : undefined;
    return { creator, salt, exitFeeBps, creatorBps, factory: ufg, treasury, feeRouter, request,
      transaction: { from: creator, to: ponsAddress, data, value }, ...(approval ? { approval } : {}) };
  }

  /**
   * Launches the coin on Pons from the wallet's account and deploys its treasury.
   * Two transactions. `onLaunchSent` runs as soon as the launch is sent: store
   * the hash there, so `deployFor` can finish the job if this call stops early.
   * A launch with a dev buy in a token sends an approval first, when the
   * allowance does not cover it: three transactions.
   */
  async function launchWithTreasury(coin: CoinParams, exitFeeBps: number,
    options: { creatorBps?: number; onLaunchSent?: (hash: Hex, prepared: PreparedLaunch) => void | Promise<void> } = {}): Promise<LaunchResult> {
    const prepared = await prepareLaunch(coin, exitFeeBps, { creator: account().address, creatorBps: options.creatorBps });
    let approveTxHash: Hex | undefined;
    if (prepared.approval) {
      const { token: quote, spender, amount, request } = prepared.approval;
      const allowance = await publicClient.readContract({ address: quote, abi: erc20Abi, functionName: "allowance", args: [prepared.creator, spender] });
      if (allowance < amount) approveTxHash = (await send(request as Call)).hash;
    }
    const launch = await send(prepared.request as Call, (hash) => options.onLaunchSent?.(hash, prepared));
    const record = await launchedToken(launch.receipt);
    if (!record) throw new UfgError("NOT_A_LAUNCH", `no launched token in ${launch.hash}`, { launchTxHash: launch.hash });
    const token = record.token;
    const base = { token, salt: prepared.salt, exitFeeBps, creatorBps: prepared.creatorBps, launchTxHash: launch.hash,
      ...(approveTxHash ? { approveTxHash } : {}) };

    try {
      const deploy = await send(deployCall(prepared.creator, prepared.salt, exitFeeBps, prepared.creatorBps, token));
      return { ...base, ...(await registrationOrThrow(token)), deployTxHash: deploy.hash };
    } catch (error) {
      // A keeper may have deployed it between the two transactions.
      const registration = await getRegistration(token);
      if (registration && isAddressEqual(registration.feeRouter, prepared.feeRouter)) return { ...base, ...registration };
      throw new UfgError("WOULD_REVERT", `the coin launched but its treasury did not deploy; call deployFor("${launch.hash}"): ${firstLine(error)}`,
        { ...base, cause: error });
    }
  }

  // ------------------------------------------------------------ deploy a missed treasury

  /**
   * The launch facts in a Pons launch transaction, or null if it is not one: either
   * `launchTokenInstant` overload sent straight to the Pons factory, with the token from
   * the `TokenLaunchedInstant` event.
   */
  async function readLaunch(txHash: Hex): Promise<LaunchFacts | null> {
    const tx = await publicClient.getTransaction({ hash: txHash });
    if (!tx.to || !isAddressEqual(tx.to, pons())) return null;
    const calldata = decodeLaunchCalldata(tx.input);
    if (!calldata) return null;
    const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") return null;
    const record = await launchedToken(receipt);
    if (!record) return null;
    return { txHash, ...calldata, token: record.token, creator: record.deployer, buybackEnabled: record.buybackEnabled };
  }

  /**
   * The facts of a Pons launch sent through another contract, such as a Safe or a smart
   * account: one per salt candidate in its calldata (`findSaltCandidates`). Empty when the
   * transaction made no Pons token or its calldata does not carry the recipient.
   */
  async function readWrappedLaunch(txHash: Hex): Promise<LaunchFacts[]> {
    const [tx, receipt] = await Promise.all([
      publicClient.getTransaction({ hash: txHash }), publicClient.getTransactionReceipt({ hash: txHash })]);
    if (receipt.status !== "success") return [];
    const record = await launchedToken(receipt);
    if (!record) return [];
    return findSaltCandidates(tx.input, record.creatorFeeRecipient).map((salt) => ({
      txHash, entrypoint: "wrapped", salt, recipient: record.creatorFeeRecipient, token: record.token, creator: record.deployer,
      buybackEnabled: record.buybackEnabled }));
  }

  /**
   * Decides whether a launch transaction can get a treasury. Reads only. A launch sent
   * through another contract is read from its calldata, as `findLaunches` reads it.
   */
  async function planDeploy(txHash: Hex): Promise<DeployPlan> {
    const facts = await readLaunch(txHash);
    if (facts) return planFromFacts(facts);
    const candidates = await readWrappedLaunch(txHash);
    if (candidates.length === 0) return { action: "skip", facts: null, code: "NOT_A_LAUNCH", reason: "not a successful Pons launch" };
    let skipped: DeployPlan | undefined;
    for (const candidate of candidates) {
      const plan = await planFromFacts(candidate);
      if (plan.action === "deploy" || (plan.code !== "NOT_A_UFG_LAUNCH" && plan.code !== "LOCAL_PREDICTION_MISMATCH")) return plan;
      skipped ??= plan;
    }
    return skipped!;
  }

  type Terms = { exitFeeBps: number; creatorBps: number; treasury: Address; feeRouter: Address };

  /**
   * The terms whose predicted router is `recipient`. `mismatch` is set when the search
   * could not run because the SDK's router code does not match the deployed factory.
   */
  async function matchTerms(creator: Address, salt: Hex, recipient: Address): Promise<{ terms: Terms | null; mismatch?: UfgError }> {
    try {
      return { terms: await findTerms(publicClient, await config(), creator, salt, recipient) };
    } catch (error) {
      if (!(error instanceof UfgError && error.code === "LOCAL_PREDICTION_MISMATCH")) throw error;
      return { terms: null, mismatch: error };
    }
  }

  async function planFromFacts(facts: LaunchFacts): Promise<DeployPlan> {
    const { terms, mismatch } = await matchTerms(facts.creator, facts.salt, facts.recipient);
    if (!terms) {
      return mismatch
        ? { action: "skip", facts, code: "LOCAL_PREDICTION_MISMATCH", reason: `the launch cannot be searched: ${mismatch.message}` }
        : { action: "skip", facts, code: "NOT_A_UFG_LAUNCH", reason: "the recipient is not this creator's predicted router for any allowed terms" };
    }
    if (facts.buybackEnabled) return { action: "skip", facts, code: "BUYBACK_ON", reason: "Pons buyback is on; the creator can only rescue this coin" };
    // The registration comes first: a coin with a treasury can also carry the rescue mark, after a
    // Pons owner redirect to another of the creator's routers and a rescue there.
    if (await getRegistration(facts.token)) return { action: "skip", facts, code: "ALREADY_DEPLOYED", reason: "treasury already deployed" };
    if (await rescuedFlag(facts.token)) return { action: "skip", facts, code: "RESCUED", reason: "the creator rescued this coin" };
    // The factory accepts one hook. A coin launched on another hook can only be rescued.
    const [hook, { ponsHook }] = await Promise.all([
      publicClient.readContract({ address: pons(), abi: ponsLaunchAbi, functionName: "hookOf", args: [facts.token] }), config()]);
    if (!isAddressEqual(hook, ponsHook)) {
      return { action: "skip", facts, code: "WRONG_HOOK", reason: `the coin is on the Pons hook ${hook}, and the factory accepts only ${ponsHook}; the creator can only rescue this coin` };
    }
    try {
      await publicClient.simulateContract(deployCall(facts.creator, facts.salt, terms.exitFeeBps, terms.creatorBps, facts.token) as
        Parameters<PublicClient["simulateContract"]>[0]);
    } catch (error) {
      return { action: "skip", facts, code: "WOULD_REVERT", reason: `deployTreasury would revert: ${firstLine(error)}` };
    }
    return { action: "deploy", facts, factory: factory(), ...terms };
  }

  /**
   * Reads the salt from a Pons launch transaction, finds the exit fee and the creator
   * share, checks the Pons record and deploys the treasury. Anyone can send it. A keeper
   * runs it for each Pons launch whose recipient is a predicted router.
   */
  async function deployFor(launchTxHash: Hex): Promise<LaunchResult> {
    const plan = await planDeploy(launchTxHash);
    if (plan.action === "skip") throw new UfgError(plan.code, plan.reason, { launchTxHash, facts: plan.facts });
    const { facts } = plan;
    const deploy = await send(deployCall(facts.creator, facts.salt, plan.exitFeeBps, plan.creatorBps, facts.token));
    return { token: facts.token, salt: facts.salt, exitFeeBps: plan.exitFeeBps, creatorBps: plan.creatorBps, launchTxHash,
      ...(await registrationOrThrow(facts.token)), deployTxHash: deploy.hash };
  }

  /**
   * Every Pons launch in [fromBlock, toBlock] that names a UFG router, from the Pons
   * factory's `TokenLaunchedInstant` events, sorted by `status`, in block order.
   * Launches whose recipient is their own creator, or another contract, are not UFG
   * launches and are left out. `creator` narrows the scan to one deployer. Blocks are
   * fetched `step` at a time; the public Robinhood RPC serves 200,000 in one call.
   * A launch without a treasury also says how long it has waited and whether that is
   * past Pons's redirect delay (`overdue`).
   */
  async function findLaunches(fromBlock: bigint, toBlock: bigint,
    options: { creator?: Address; step?: bigint; concurrency?: number } = {}): Promise<ScannedLaunch[]> {
    const step = options.step ?? 50_000n;
    const concurrency = options.concurrency ?? 8;
    const logs: LaunchLog[] = [];
    for (let start = fromBlock; start <= toBlock; start += step) {
      const end = start + step - 1n < toBlock ? start + step - 1n : toBlock;
      const events = await publicClient.getContractEvents({ address: pons(), abi: ponsLaunchAbi, eventName: "TokenLaunchedInstant",
        args: options.creator ? { deployer: options.creator } : undefined, fromBlock: start, toBlock: end });
      logs.push(...events.map((log) => ({
        token: log.args.token!, creator: log.args.deployer!, pairToken: log.args.pairToken!,
        launchConfigId: log.args.launchConfigId!, blockNumber: log.blockNumber, txHash: log.transactionHash,
      })));
    }
    const clock = logs.length ? await redirectClock() : undefined;
    const found: ScannedLaunch[] = [];
    for (let i = 0; i < logs.length; i += concurrency) {
      const batch = await Promise.all(logs.slice(i, i + concurrency).map((log) => classifyLaunch(log, clock)));
      found.push(...batch.filter((launch): launch is ScannedLaunch => launch !== null));
    }
    return found;
  }

  /** What a launch event says about a launch. */
  type LaunchLog = Pick<ScannedLaunch, "token" | "creator" | "pairToken" | "launchConfigId" | "blockNumber" | "txHash">;
  /** The latest block's time and Pons's redirect delay, read once per scan. The delay is undefined when it cannot be read. */
  type RedirectClock = { now: bigint; delay: bigint | undefined };

  async function redirectClock(): Promise<RedirectClock> {
    const [block, delay] = await Promise.all([
      publicClient.getBlock({ blockTag: "latest" }),
      getRedirectDelay().catch(() => undefined),
    ]);
    return { now: block.timestamp, delay };
  }

  /**
   * Pons's `creatorFeeRedirectDelay()`, in seconds: how long after a launch the Pons
   * owner must wait before it can redirect the coin's creator fees. The Pons owner can
   * change it, down to 0. A keeper must deploy a waiting treasury within it, and alert
   * when it changes.
   */
  async function getRedirectDelay(): Promise<bigint> {
    return publicClient.readContract({ address: pons(), abi: ponsLaunchAbi, functionName: "creatorFeeRedirectDelay" });
  }

  /**
   * Sorts one launch. Null when it is not a UFG launch. A launch that has no treasury
   * also gets its waiting time, measured against Pons's redirect delay.
   */
  async function classifyLaunch(launch: LaunchLog, clock?: RedirectClock): Promise<ScannedLaunch | null> {
    const sorted = await sortLaunch(launch);
    if (!sorted || sorted.status === "deployed") return sorted;
    const [{ timestamp: launchedAt }, { now, delay }] = await Promise.all([
      publicClient.getBlock({ blockNumber: launch.blockNumber }), clock ?? redirectClock()]);
    const waitedSeconds = now > launchedAt ? now - launchedAt : 0n;
    return { ...sorted, launchedAt, waitedSeconds, ...(delay === undefined ? {} : { redirectDelay: delay, overdue: waitedSeconds >= delay }) };
  }

  /** The status of one launch. Null when it is not a UFG launch. The cheap checks run first, the calldata read last. */
  async function sortLaunch(launch: LaunchLog): Promise<ScannedLaunch | null> {
    const { token, creator, txHash } = launch;
    const [record, registration] = await Promise.all([ponsRecord(token), getRegistration(token)]);
    const base = { ...launch, recipient: record.creatorFeeRecipient, registration, plan: null };
    // The registration comes first: a coin with a treasury is `deployed`, whatever its rescue mark says.
    if (registration) return { ...base, status: "deployed", reason: "treasury deployed" };
    if (await rescuedFlag(token)) {
      const reason = "the creator rescued this coin";
      return { ...base, status: "blocked", plan: { action: "skip", facts: null, code: "RESCUED", reason }, reason };
    }
    // A router is never the creator, has no code before its treasury deploys, and has no key, so it never sent a transaction.
    if (isAddressEqual(record.creatorFeeRecipient, record.deployer)) return null;
    const [code, nonce] = await Promise.all([
      publicClient.getCode({ address: record.creatorFeeRecipient }),
      publicClient.getTransactionCount({ address: record.creatorFeeRecipient }),
    ]);
    if (code || nonce > 0) return null;

    // A direct launch decodes; a wrapped one yields salt candidates, which the prediction confirms or rejects.
    const tx = await publicClient.getTransaction({ hash: txHash });
    const direct = tx.to && isAddressEqual(tx.to, pons()) ? decodeLaunchCalldata(tx.input) : null;
    const salts = direct ? [direct.salt] : findSaltCandidates(tx.input, record.creatorFeeRecipient);
    if (salts.length === 0) {
      // The current recipient can change after launch. When the launch named the creator, the current
      // recipient was set later: the launch's salt says nothing about it. It stays `unknown`,
      // because a creator could still point it at a router built from a salt only they know.
      if (findSaltCandidates(tx.input, creator).length > 0) {
        return { ...base, status: "unknown", reason: `the fee recipient was changed after launch: the launch named the creator ${creator}, and Pons now names ${record.creatorFeeRecipient}, so the launch carries no salt for it` };
      }
      return { ...base, status: "unknown", reason: `the launch was sent through ${tx.to ?? "a contract creation"} and its calldata does not carry the recipient, so the salt cannot be recovered` };
    }
    let unsearched: DeployPlan | undefined;
    for (const salt of salts) {
      const facts: LaunchFacts = { txHash, entrypoint: direct?.entrypoint ?? "wrapped", salt, recipient: record.creatorFeeRecipient,
        token, creator, buybackEnabled: record.buybackEnabled, ...(direct?.hook ? { hook: direct.hook } : {}) };
      const plan = await planFromFacts(facts);
      if (plan.action === "skip" && plan.code === "NOT_A_UFG_LAUNCH") continue;
      if (plan.action === "skip" && plan.code === "LOCAL_PREDICTION_MISMATCH") { unsearched = plan; continue; }
      return { ...base, status: plan.action === "deploy" ? "waiting" : "blocked", plan,
        reason: plan.action === "deploy" ? "the treasury can deploy now" : plan.reason };
    }
    // It may be a launch the SDK cannot recognise until its router code matches the factory.
    if (unsearched?.action === "skip") return { ...base, status: "unknown", plan: unsearched, reason: unsearched.reason };
    return null;
  }

  // ------------------------------------------------------------ read

  /** The factory's record of the token's treasury, or null for a coin without a treasury. */
  async function getRegistration(token: Address): Promise<Registration | null> {
    const address = factory();
    const [creator, treasury, feeRouter] = await publicClient.readContract({ address, abi: ufgFactoryAbi, functionName: "launches", args: [token] });
    return treasury === zeroAddress ? null : { creator, treasury, feeRouter, factory: address };
  }

  async function registrationOrThrow(token: Address): Promise<Registration> {
    const registration = await getRegistration(token);
    if (!registration) throw new UfgError("NO_TREASURY", `${token} has no UFG treasury`, { token });
    return registration;
  }

  /**
   * True when the creator rescued the coin and it has no treasury. It reads the
   * registration first: a coin with a treasury is never reported as rescued. The
   * factory can show both a treasury and the rescue mark for one coin, after a Pons
   * owner redirect to another of the creator's routers and a rescue there.
   */
  async function isRescued(token: Address): Promise<boolean> {
    if (await getRegistration(token)) return false;
    return rescuedFlag(token);
  }

  /**
   * Whether Pons still pays the coin's creator fees to its UFG router. The router comes
   * from `launches(token)` on the configured UFG factory, never from the caller.
   *
   * - `active`: a valid Pons record for the token names the registered router.
   * - `redirected`: a valid Pons record for the token names another recipient.
   * - `rescued`: the factory has no treasury for the token, and has its rescue mark.
   *   The treasury is read first: a coin with both is never `rescued`.
   * - `pending`: the factory has no treasury for the token, Pons has a valid record of it,
   *   and its launch transaction names this creator's predicted router: the salt in the
   *   launch calldata and some allowed terms give the recipient. So it is a UFG launch.
   *   A UFG launch that can only be rescued, such as one with buyback on, is `pending`
   *   too, until its creator rescues it; `planDeploy` says which.
   * - `unknown`: anything else: a read or a decode that fails, a missing record, a record
   *   for another token, a router whose `isRecipient()` contradicts the record, or a
   *   coin without a treasury whose launch is not found or is not a UFG launch.
   *
   * A valid record has `exists` and names the token asked for. `isRecipient()` alone
   * decides nothing: a false result or a failed call never gives `redirected`. The
   * status says nothing about the reserve: a redirect does not stop redemptions.
   *
   * The salt is only in the launch transaction. For a coin without a treasury, pass
   * `launchTxHash` when the caller stored it (`onLaunchSent`). Without it the SDK looks
   * for the token's launch event in the last `lookbackBlocks` blocks: one log query,
   * 200,000 blocks by default, about five hours on Robinhood Chain. An older launch
   * without a treasury then reads `unknown`.
   */
  async function getRecipientStatus(token: Address, options: { launchTxHash?: Hex; lookbackBlocks?: bigint } = {}): Promise<RecipientStatus> {
    factory(); // A client without a factory is a setup error, not a status.
    let registration: Registration | null;
    try {
      registration = await getRegistration(token);
    } catch {
      return "unknown";
    }
    try {
      if (!registration) {
        if (await rescuedFlag(token)) return "rescued";
        const record = await ponsRecord(token);
        if (!record.exists || !isAddressEqual(record.token, token)) return "unknown";
        const launchTxHash = options.launchTxHash ?? await findLaunchTx(token, options.lookbackBlocks ?? 200_000n);
        if (!launchTxHash) return "unknown";
        // The plan matches the launch's salt and recipient against the factory. These outcomes all follow a match.
        const plan = await planDeploy(launchTxHash);
        if (!plan.facts || !isAddressEqual(plan.facts.token, token)) return "unknown";
        const isUfgLaunch = plan.action === "deploy" || ["BUYBACK_ON", "WRONG_HOOK", "WOULD_REVERT"].includes(plan.code);
        return isUfgLaunch ? "pending" : "unknown";
      }
      const { feeRouter } = registration;
      const [record, hint] = await Promise.all([
        ponsRecord(token),
        publicClient.readContract({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "isRecipient" }),
      ]);
      if (!record.exists || !isAddressEqual(record.token, token)) return "unknown";
      const named = isAddressEqual(record.creatorFeeRecipient, feeRouter);
      if (hint !== named) return "unknown";
      return named ? "active" : "redirected";
    } catch {
      return "unknown";
    }
  }

  /** The transaction that launched `token`, from the Pons factory's launch event in the last `lookback` blocks, or undefined. */
  async function findLaunchTx(token: Address, lookback: bigint): Promise<Hex | undefined> {
    const latest = (await publicClient.getBlock({ blockTag: "latest" })).number;
    const fromBlock = latest >= lookback ? latest - lookback + 1n : 0n;
    const logs = await publicClient.getContractEvents({ address: pons(), abi: ponsLaunchAbi, eventName: "TokenLaunchedInstant",
      args: { token }, fromBlock, toBlock: latest });
    return logs[0]?.transactionHash;
  }

  /** The creator share and the amount booked for the creator. */
  async function creatorTerms(registration: Registration): Promise<{ creatorBps: number; creatorOwed: bigint }> {
    const [creatorBps, creatorOwed] = await Promise.all([
      publicClient.readContract({ address: registration.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "CREATOR_BPS" }),
      publicClient.readContract({ address: registration.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "creatorOwed" }),
    ]);
    return { creatorBps, creatorOwed };
  }

  /**
   * The treasury's reserve, supply, backing, exit fee and creator share. Null for a
   * coin without a treasury. The router's `balanceOf` already leaves out the creator
   * share, so `claimable` and the backing count only what reaches the treasury.
   */
  async function getTreasury(token: Address): Promise<TreasuryState | null> {
    const registration = await getRegistration(token);
    if (!registration) return null;
    const read = <F extends "treasury" | "effectiveSupply" | "EXIT_FEE_BPS" | "quote">(functionName: F) =>
      publicClient.readContract({ address: registration.treasury, abi: ufgLaunchTreasuryAbi, functionName });
    const [reserve, effectiveSupply, exitFeeBps, quote, claimable, creator] = await Promise.all([
      read("treasury"), read("effectiveSupply"), read("EXIT_FEE_BPS"), read("quote"),
      // The router's view reads the escrow, which can fail. A redemption still works then, from the reserve.
      publicClient.readContract({ address: registration.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "balanceOf",
        args: [registration.treasury] }).catch(() => 0n),
      creatorTerms(registration),
    ] as const);
    const backingPerToken = effectiveSupply === 0n ? 0n : ((reserve + claimable) * 10n ** 18n) / effectiveSupply;
    return { token, ...registration, quote, reserve, claimable, effectiveSupply, backingPerToken, exitFeeBps, ...creator };
  }

  /** The router's creator share. Throws `NO_TREASURY` for a coin without a treasury. */
  async function getCreatorShare(token: Address): Promise<CreatorShare> {
    const registration = await registrationOrThrow(token);
    const read = <F extends "CREATOR" | "CREATOR_BPS" | "creatorOwed" | "totalCreatorFees">(functionName: F) =>
      publicClient.readContract({ address: registration.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName });
    const [creator, creatorBps, creatorOwed, totalCreatorFees] = await Promise.all([
      read("CREATOR"), read("CREATOR_BPS"), read("creatorOwed"), read("totalCreatorFees")]);
    return { creator, creatorBps, creatorOwed, totalCreatorFees };
  }

  /**
   * The payout for `amount` tokens after the exit fee. It counts the fees a
   * redemption claims from the escrow first, so it can exceed the treasury's
   * own `quoteRedeem`, which counts only the reserve held.
   */
  async function quoteRedeem(token: Address, amount: bigint): Promise<bigint> {
    const state = await getTreasury(token);
    if (!state) throw new UfgError("NO_TREASURY", `${token} has no UFG treasury`, { token });
    return payout(state, amount);
  }

  /** The treasury's redemption math, rounding down as it does. */
  function payout(state: TreasuryState, amount: bigint): bigint {
    if (state.effectiveSupply === 0n) return 0n;
    const gross = (amount * (state.reserve + state.claimable)) / state.effectiveSupply;
    return (gross * BigInt(10_000 - state.exitFeeBps)) / 10_000n;
  }

  /** The treasuries the factory deployed in [fromBlock, toBlock], from its `TreasuryDeployed` events, in block order. */
  async function findTreasuries(fromBlock: bigint, toBlock: bigint): Promise<DeployedTreasury[]> {
    const address = factory();
    const logs = await publicClient.getContractEvents({ address, abi: ufgFactoryAbi, eventName: "TreasuryDeployed", fromBlock, toBlock });
    return logs.map((log) => ({
      token: log.args.token!, creator: log.args.creator!, treasury: log.args.treasury!, feeRouter: log.args.feeRouter!,
      factory: address, salt: log.args.salt!, exitFeeBps: log.args.exitFeeBps!, creatorBps: log.args.creatorBps!,
      blockNumber: log.blockNumber, txHash: log.transactionHash,
    }));
  }

  // ------------------------------------------------------------ collect

  function eventsFrom<const abi extends typeof ufgLaunchTreasuryAbi | typeof ufgLaunchFeeRouterAbi>(abi: abi, address: Address, logs: Log[]) {
    return parseEventLogs({ abi, logs: logs.filter((log) => isAddressEqual(log.address, address)) });
  }

  /**
   * Claims the fees waiting in the Pons escrow into the treasury's reserve.
   * The router keeps UFG's slice as `pendingPlatformFees` and books the creator
   * share. Anyone can send it. `claimed` is what reached the reserve;
   * `platformFee` is UFG's slice of the claim; `feeClaimFailed` means the escrow
   * refused and nothing moved.
   */
  async function collect(token: Address) {
    const { treasury, feeRouter } = await registrationOrThrow(token);
    // The escrow claim runs inside a `try`, so a plain gas estimate finds the smallest gas at which the
    // claim fails quietly. Estimate the claim itself, from the treasury, and send enough for it.
    let gas: bigint | undefined;
    try {
      const inner = await publicClient.estimateGas({ account: treasury, to: feeRouter, data: encodeFunctionData({ abi: ufgLaunchFeeRouterAbi, functionName: "claim" }) });
      gas = (inner * 64n) / 63n + 100_000n;
    } catch {
      // The claim would fail anyway. The treasury logs that as `FeeClaimFailed`.
    }
    const { hash, receipt } = await send({ address: treasury, abi: ufgLaunchTreasuryAbi, functionName: "collect", gas });
    const treasuryEvents = eventsFrom(ufgLaunchTreasuryAbi, treasury, receipt.logs);
    const routerEvents = eventsFrom(ufgLaunchFeeRouterAbi, feeRouter, receipt.logs);
    const collected = treasuryEvents.find((event) => event.eventName === "Collected");
    const fees = routerEvents.find((event) => event.eventName === "FeesCollected");
    const credited = routerEvents.find((event) => event.eventName === "CreatorCredited");
    return {
      hash,
      claimed: collected?.eventName === "Collected" ? collected.args.amount : 0n,
      platformFee: fees?.eventName === "FeesCollected" ? fees.args.platformFee : 0n,
      /** The creator share this claim booked in the router. `releaseCreatorFees` pays it out. */
      creatorCredited: credited?.eventName === "CreatorCredited" ? credited.args.amount : 0n,
      feeClaimFailed: treasuryEvents.some((event) => event.eventName === "FeeClaimFailed"),
    };
  }

  /** Moves UFG's slice from the router to the revenue splitter. Anyone can send it. `released` is zero when nothing waited. */
  async function releasePlatformFees(token: Address) {
    const { feeRouter } = await registrationOrThrow(token);
    const { hash, receipt } = await send({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "releasePlatformFees" });
    const released = eventsFrom(ufgLaunchFeeRouterAbi, feeRouter, receipt.logs).find((event) => event.eventName === "PlatformFeesReleased");
    return { hash, released: released?.eventName === "PlatformFeesReleased" ? released.args.amount : 0n };
  }

  /**
   * What `collect`, `releasePlatformFees` and `releaseCreatorFees` would move: fees waiting
   * in the escrow for the treasury, UFG's slice waiting in the router, and the creator share
   * booked in the router.
   */
  async function getCollectable(token: Address) {
    const registration = await registrationOrThrow(token);
    const { treasury, feeRouter } = registration;
    const [claimable, pendingPlatformFees, quote, { creatorOwed }] = await Promise.all([
      publicClient.readContract({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "balanceOf", args: [treasury] }).catch(() => 0n),
      publicClient.readContract({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "pendingPlatformFees" }),
      publicClient.readContract({ address: treasury, abi: ufgLaunchTreasuryAbi, functionName: "quote" }),
      creatorTerms(registration),
    ]);
    return { treasury, feeRouter, quote, claimable, pendingPlatformFees, creatorOwed };
  }

  // ------------------------------------------------------------ creator share

  /** The `releaseCreatorFees` call, unsent, for a Safe, a multisig or a bot that signs elsewhere. Anyone can send it. */
  async function buildReleaseCreatorFees(token: Address): Promise<{ to: Address; data: Hex }> {
    const { feeRouter } = await registrationOrThrow(token);
    return { to: feeRouter, data: encodeFunctionData({ abi: ufgLaunchFeeRouterAbi, functionName: "releaseCreatorFees" }) };
  }

  /**
   * Pays the creator share booked in the router to the creator, and to no other
   * address. Anyone can send it, so a keeper can deliver the share. `released` is 0
   * when nothing was booked. Fees still in the Pons escrow are booked only by
   * `collect` or a redemption; `collectAndRelease` does both.
   */
  async function releaseCreatorFees(token: Address) {
    const { feeRouter } = await registrationOrThrow(token);
    let sent;
    try {
      sent = await send({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "releaseCreatorFees" });
    } catch (error) {
      if (error instanceof UfgError && revertName(error.details?.cause) === "PaymentFailed") {
        throw new UfgError("CREATOR_REJECTS",
          "the creator's address rejects the payment; the share stays booked, and the creator can take it with withdrawCreator(token, to)",
          { token, cause: error });
      }
      throw error;
    }
    const released = eventsFrom(ufgLaunchFeeRouterAbi, feeRouter, sent.receipt.logs).find((event) => event.eventName === "CreatorFeesReleased");
    return { hash: sent.hash, released: released?.eventName === "CreatorFeesReleased" ? released.args.amount : 0n };
  }

  /** Checks a `withdrawCreator` recipient: not the zero address and not the router itself. */
  function checkRecipient(to: Address, feeRouter: Address) {
    if (isAddressEqual(to, zeroAddress) || isAddressEqual(to, feeRouter)) {
      throw new UfgError("BAD_RECIPIENT", `cannot withdraw the creator share to ${to}`, { to });
    }
  }

  /** The `withdrawCreator(to)` call, unsent, for a creator that is a Safe or a multisig. Only the creator can send it. */
  async function buildWithdrawCreator(token: Address, to: Address): Promise<{ to: Address; data: Hex }> {
    const { feeRouter } = await registrationOrThrow(token);
    checkRecipient(to, feeRouter);
    return { to: feeRouter, data: encodeFunctionData({ abi: ufgLaunchFeeRouterAbi, functionName: "withdrawCreator", args: [to] }) };
  }

  /**
   * Sends the creator share booked in the router to `to`. Only the creator can send it.
   * Use it when the creator's own address cannot take the payment, or to send the
   * share elsewhere. `collectFirst` runs `collect` before, to book fees still in the escrow.
   */
  async function withdrawCreator(token: Address, to: Address, options: { collectFirst?: boolean } = {}) {
    const { feeRouter } = await registrationOrThrow(token);
    checkRecipient(to, feeRouter);
    const sender = account().address;
    const creator = await publicClient.readContract({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "CREATOR" });
    if (!isAddressEqual(sender, creator)) throw new UfgError("NOT_CREATOR", `${sender} is not the creator of ${token}; ${creator} is`, { token, creator });
    const collectTxHash = options.collectFirst ? (await collect(token)).hash : undefined;
    const { hash, receipt } = await send({ address: feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "withdrawCreator", args: [to] });
    const withdrawn = eventsFrom(ufgLaunchFeeRouterAbi, feeRouter, receipt.logs).find((event) => event.eventName === "CreatorWithdrawn");
    return { hash, collectTxHash, withdrawn: withdrawn?.eventName === "CreatorWithdrawn" ? withdrawn.args.amount : 0n };
  }

  /**
   * For a keeper: `collect`, then `releaseCreatorFees` when a creator share is booked.
   * A release that fails does not undo the collect; its error comes back as
   * `releaseError` instead of being thrown.
   */
  async function collectAndRelease(token: Address) {
    const registration = await registrationOrThrow(token);
    const collected = await collect(token);
    const owed = await publicClient.readContract({ address: registration.feeRouter, abi: ufgLaunchFeeRouterAbi, functionName: "creatorOwed" });
    if (owed === 0n) return { collect: collected };
    try {
      return { collect: collected, release: await releaseCreatorFees(token) };
    } catch (error) {
      return { collect: collected, releaseError: error as Error };
    }
  }

  // ------------------------------------------------------------ redeem and rescue

  /**
   * Burns `amount` tokens for their share of the reserve. Approves the treasury
   * first if needed, and sets the minimum output `slippageBps` under the quote.
   */
  async function redeem(token: Address, amount: bigint, slippageBps: number, options: { to?: Address } = {}) {
    checkSlippage(slippageBps);
    const owner = account().address;
    const state = await getTreasury(token);
    if (!state) throw new UfgError("NO_TREASURY", `${token} has no UFG treasury`, { token });
    const { treasury } = state;
    const quote = payout(state, amount);
    if (quote === 0n) throw new UfgError("ZERO_PAYOUT", `${amount} tokens redeem for nothing`, { token, amount });
    const minOut = (quote * BigInt(10_000 - slippageBps)) / 10_000n;

    let approveTxHash: Hex | undefined;
    const allowance = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, treasury] });
    if (allowance < amount) {
      approveTxHash = (await send({ address: token, abi: erc20Abi, functionName: "approve", args: [treasury, amount] })).hash;
    }
    const { hash, receipt } = await send({ address: treasury, abi: ufgLaunchTreasuryAbi, functionName: "redeem",
      args: [amount, minOut, options.to ?? owner] });
    const events = parseEventLogs({ abi: ufgLaunchTreasuryAbi, logs: receipt.logs.filter((log) => isAddressEqual(log.address, treasury)) });
    const redeemed = events.find((event) => event.eventName === "Redeemed");
    return {
      hash, approveTxHash, quote, minOut,
      /** What the treasury paid. It can differ from `quote` when fees moved between the quote and the redemption. */
      paid: redeemed?.eventName === "Redeemed" ? redeemed.args.paid : 0n,
      /** True when the escrow claim inside the redemption failed, as in a Pons outage. The payout then came from the held reserve only. */
      feeClaimFailed: events.some((event) => event.eventName === "FeeClaimFailed"),
    };
  }

  /**
   * Hands a coin that can never get a treasury back to its creator. Only the
   * creator can send it, with the salt of the launch. Final: the coin can never
   * get a treasury after it.
   *
   * Without `exitFeeBps`, the SDK finds the terms itself; pass them (with
   * `creatorBps`) when the search cannot run, as when the SDK's router code does
   * not match the factory.
   *
   * It does not look at the coin's registration: the factory lets a creator rescue
   * under another salt after a Pons owner redirect, to take the fees credited there.
   */
  async function rescue(token: Address, salt: Hex, exitFeeBps?: number, options: { creatorBps?: number } = {}) {
    if (exitFeeBps !== undefined) checkExitFee(exitFeeBps);
    if (options.creatorBps !== undefined) checkCreatorShare(options.creatorBps);
    const creator = account().address;
    const record = await ponsRecord(token);
    if (!record.exists || !isAddressEqual(record.deployer, creator)) {
      throw new UfgError("NOT_CREATOR", `${creator} did not launch ${token}`, { token });
    }
    const recipient = record.creatorFeeRecipient;

    let terms: Terms | null = null;
    let mismatch: UfgError | undefined;
    if (exitFeeBps === undefined) {
      ({ terms, mismatch } = await matchTerms(creator, salt, recipient));
    } else {
      const creatorBps = options.creatorBps ?? 0;
      const [treasury, feeRouter] = await predictAddresses(creator, salt, exitFeeBps, creatorBps);
      if (isAddressEqual(feeRouter, recipient)) terms = { exitFeeBps, creatorBps, treasury, feeRouter };
    }
    if (!terms) {
      throw new UfgError(mismatch ? "LOCAL_PREDICTION_MISMATCH" : "NOT_A_UFG_LAUNCH",
        mismatch ? `${mismatch.message}; or pass exitFeeBps and creatorBps` : "the coin's recipient is not this creator's router for this salt and any allowed terms",
        { token, salt, exitFeeBps, creatorBps: options.creatorBps });
    }
    const { hash } = await send({ address: factory(), abi: ufgFactoryAbi, functionName: "rescue", args: [salt, terms.exitFeeBps, terms.creatorBps, token] });
    return { hash, feeRouter: terms.feeRouter, factory: factory(), exitFeeBps: terms.exitFeeBps, creatorBps: terms.creatorBps };
  }

  return {
    addresses: { ponsFactory, ufgFactory },
    checkLaunchCompatibility,
    prepareLaunch,
    launchWithTreasury,
    deployFor,
    planDeploy,
    readLaunch,
    findLaunches,
    getRedirectDelay,
    getRegistration,
    getRecipientStatus,
    isRescued,
    findTreasuries,
    getTreasury,
    getCollectable,
    getCreatorShare,
    collect,
    releasePlatformFees,
    releaseCreatorFees,
    withdrawCreator,
    collectAndRelease,
    buildReleaseCreatorFees,
    buildWithdrawCreator,
    quoteRedeem,
    redeem,
    rescue,
  };
}

export type UfgClient = ReturnType<typeof createUfgClient>;
