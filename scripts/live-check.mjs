// Read-only check of the built SDK against the live Robinhood Chain. Sends nothing.
//
//   npm run live-check [-- --recent <blocks>]      (builds first)
//   node scripts/live-check.mjs [--recent <blocks>]  (uses the existing dist/)
//
// ROBINHOOD_RPC_URL overrides the public RPC. It checks:
// 1. The deployed UFGFactoryV3: that the address has code, its wiring, splitter, platform
//    share, steps and caps against the SDK's constants, the Pons hook and escrow it accepts,
//    that Pons still fits it, and that the SDK predicts the router and the treasury the
//    factory predicts for terms across the grid.
// 2. Every treasury the factory has deployed: the SDK's registration, state, quote, creator
//    share and recipient status against the factory, the treasury, the router and Pons,
//    and the router and treasury addresses rebuilt from the deployment's terms.
// 3. A scan of the most recent blocks (default 200,000, about five hours).
import { randomBytes } from "node:crypto";
import { bytesToHex, createPublicClient, formatEther, http, isAddressEqual, parseAbi } from "viem";
import {
  ADDRESSES, CREATOR_STEP_BPS, EXIT_FEE_STEP_BPS, MAX_CREATOR_BPS, MAX_EXIT_FEE_BPS, PONS_REFERENCE, createUfgClient, ponsLaunchAbi, predictRouter,
  predictTreasury, readFactoryConfig, robinhoodChain, ufgFactoryAbi, ufgLaunchTreasuryAbi,
} from "../dist/index.js";

const RPC = process.env.ROBINHOOD_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const recentFlag = process.argv.indexOf("--recent");
const RECENT = BigInt(recentFlag >= 0 ? process.argv[recentFlag + 1] : 200_000);
// The public RPC serves 200,000 blocks of logs per call and rate-limits bursts.
const STEP = 200_000n;
// The block the factory was deployed in; findTreasuries scans from it.
const FACTORY_BLOCK = 136_729_488n;
// UFG's share of trading volume, in bps.
const PLATFORM_VOLUME_BPS = 5n;
// The revenue splitter proxy the factory was deployed with.
const SPLITTER = "0x267c89e07C5eF503C0B6CC1fa9bd0437f521fB06";
// Terms for the prediction check: both ends of each grid, common pairs and rare ones.
const PREDICTION_TERMS = [[0, 0], [2000, 9000], [500, 3000], [1330, 4700], [10, 100], [2000, 0]];
// Sample creators: three of anvil's public default accounts. No key is used; they are only inputs to the prediction.
const PREDICTION_CREATORS = ["0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"];
const factoryViews = parseAbi([
  "function launchCount() view returns (uint256)",
  "function PLATFORM_VOLUME_BPS() view returns (uint16)",
  "function MAX_EXIT_FEE_BPS() view returns (uint16)",
  "function EXIT_FEE_STEP_BPS() view returns (uint16)",
  "function MAX_CREATOR_BPS() view returns (uint16)",
  "function CREATOR_STEP_BPS() view returns (uint16)",
]);

const publicClient = createPublicClient({ chain: robinhoodChain, transport: http(RPC, { retryCount: 6, retryDelay: 3_000 }) });
const ufg = createUfgClient({ publicClient });
const live = ADDRESSES[robinhoodChain.id];
const factory = live.ufgFactory;

let failures = 0;
const check = (ok, label, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? `  (${detail})` : ""}`);
};
const eth = (wei) => `${formatEther(wei)}`;
const view = (functionName) => publicClient.readContract({ address: factory, abi: factoryViews, functionName });

console.log(`Live check against ${RPC}`);
const latest = await publicClient.getBlockNumber();
console.log(`Latest block ${latest}. UFG factory ${factory}, Pons factory ${live.ponsFactory}\n`);

// 1 ------------------------------------------------------------------------
console.log("1. The deployed factory");
const code = await publicClient.getCode({ address: factory });
check(!!code && code.length > 2, "the address has code", `${code ? (code.length - 2) / 2 : 0} bytes, deployed in block ${FACTORY_BLOCK}`);
const config = await readFactoryConfig(publicClient, factory);
check(isAddressEqual(config.ponsFactory, live.ponsFactory), "it points at the Pons factory in ADDRESSES", config.ponsFactory);
check(isAddressEqual(config.splitter, SPLITTER), "it pays UFG's share to the revenue splitter proxy", config.splitter);
check(isAddressEqual(config.ponsHook, PONS_REFERENCE.defaultHook), "it accepts the Pons default hook the SDK has on record", config.ponsHook);
check(isAddressEqual(config.ponsEscrow, PONS_REFERENCE.feeEscrow), "it uses the Pons fee escrow the SDK has on record", config.ponsEscrow);
const platform = BigInt(await view("PLATFORM_VOLUME_BPS"));
check(platform === PLATFORM_VOLUME_BPS, `UFG takes ${PLATFORM_VOLUME_BPS} bps of volume`, `${platform} bps`);
const [maxFee, feeStep, maxShare, shareStep] = await Promise.all(
  ["MAX_EXIT_FEE_BPS", "EXIT_FEE_STEP_BPS", "MAX_CREATOR_BPS", "CREATOR_STEP_BPS"].map((fn) => view(fn).then(Number)));
check(maxFee === MAX_EXIT_FEE_BPS && feeStep === EXIT_FEE_STEP_BPS && maxShare === MAX_CREATOR_BPS && shareStep === CREATOR_STEP_BPS,
  "its steps and caps match the SDK's constants", `fee ≤ ${maxFee} by ${feeStep}, share ≤ ${maxShare} by ${shareStep}`);
check(config.localPrediction, "the SDK's router code predicts what the factory predicts");
// `localPrediction` compares one router. This compares the router and the treasury for terms across the grid.
for (const [i, [fee, share]] of PREDICTION_TERMS.entries()) {
  const creator = PREDICTION_CREATORS[i % PREDICTION_CREATORS.length];
  const salt = bytesToHex(randomBytes(32));
  const [treasury, feeRouter] = await publicClient.readContract({ address: factory, abi: ufgFactoryAbi, functionName: "predictAddresses",
    args: [creator, salt, fee, share] });
  const local = { feeRouter: predictRouter(config, creator, salt, fee, share), treasury: predictTreasury(config, creator, salt, fee, share) };
  check(isAddressEqual(local.feeRouter, feeRouter) && isAddressEqual(local.treasury, treasury),
    `the factory predicts as the SDK does for exit fee ${fee}, creator share ${share}`,
    `creator ${creator}, salt ${salt}: router ${local.feeRouter} / ${feeRouter}, treasury ${local.treasury} / ${treasury} (SDK / factory)`);
}
// The checks before a launch: Pons's default hook, its escrow and the hook's escrow.
const fits = await ufg.checkLaunchCompatibility().then(() => "", (error) => error.message);
check(fits === "", "Pons still fits the factory, so a launch can get a treasury", fits);
console.log(`  Pons creatorFeeRedirectDelay: ${await ufg.getRedirectDelay()} s`);

// 2 ------------------------------------------------------------------------
console.log("\n2. Every treasury the factory deployed");
const treasuries = [];
for (let start = FACTORY_BLOCK; start <= latest; start += STEP) {
  const end = start + STEP - 1n < latest ? start + STEP - 1n : latest;
  treasuries.push(...await ufg.findTreasuries(start, end));
}
const count = await view("launchCount");
check(BigInt(treasuries.length) === count, "findTreasuries finds every deployment", `${treasuries.length} found, factory launchCount ${count}`);

const rows = [];
for (const t of treasuries) {
  const label = `${t.token.slice(0, 10)}…`;
  const problems = [];
  const [registration, state, record, recipientStatus] = await Promise.all([
    ufg.getRegistration(t.token), ufg.getTreasury(t.token),
    publicClient.readContract({ address: live.ponsFactory, abi: ponsLaunchAbi, functionName: "getLaunchedToken", args: [t.token] }),
    ufg.getRecipientStatus(t.token),
  ]);
  if (!registration || !isAddressEqual(registration.treasury, t.treasury) || !isAddressEqual(registration.feeRouter, t.feeRouter)) problems.push("registration differs from the event");
  // The Pons owner can redirect a coin's fees. Anything but `active` is reported.
  if (recipientStatus !== "active") problems.push(`recipient status is ${recipientStatus}`);
  if (!isAddressEqual(record.creatorFeeRecipient, t.feeRouter)) problems.push("Pons names another fee recipient");
  if (!isAddressEqual(predictRouter(config, t.creator, t.salt, t.exitFeeBps, t.creatorBps), t.feeRouter)) problems.push("router not rebuilt from the deployment's terms");
  if (!isAddressEqual(predictTreasury(config, t.creator, t.salt, t.exitFeeBps, t.creatorBps), t.treasury)) problems.push("treasury not rebuilt from the deployment's terms");
  if (!state) problems.push("getTreasury is null");
  else {
    if (state.exitFeeBps !== t.exitFeeBps) problems.push("exit fee differs from the event");
    if (state.creatorBps !== t.creatorBps) problems.push(`creator share ${state.creatorBps} differs from the event's ${t.creatorBps}`);
    const backing = state.effectiveSupply === 0n ? 0n : (state.reserve + state.claimable) * 10n ** 18n / state.effectiveSupply;
    if (backing !== state.backingPerToken) problems.push("backing does not add up");
    // The treasury's own quote counts only its reserve; the SDK's adds the fees waiting in the escrow.
    const amount = 10n ** 18n * 1_000_000n;
    const [sdkQuote, onChain, share] = await Promise.all([
      ufg.quoteRedeem(t.token, amount),
      publicClient.readContract({ address: t.treasury, abi: ufgLaunchTreasuryAbi, functionName: "quoteRedeem", args: [amount] }),
      ufg.getCreatorShare(t.token),
    ]);
    if (sdkQuote < onChain) problems.push(`SDK quote ${sdkQuote} under the treasury's ${onChain}`);
    if (state.claimable === 0n && sdkQuote !== onChain) problems.push(`no fees waiting, yet quotes differ: ${sdkQuote} vs ${onChain}`);
    if (!isAddressEqual(share.creator, t.creator)) problems.push("the router's creator is not the launch's creator");
    if (share.creatorBps !== t.creatorBps) problems.push("the router's share differs from the event");
    if (share.creatorOwed !== state.creatorOwed) problems.push("creatorOwed differs between getTreasury and getCreatorShare");
    if (share.creatorOwed > share.totalCreatorFees) problems.push("more owed than ever booked");
    rows.push({ coin: label, block: t.blockNumber, exitFee: `${t.exitFeeBps / 100}%`, creator: `${t.creatorBps / 100}%`, recipient: recipientStatus,
      reserve: eth(state.reserve), claimable: eth(state.claimable), owedToCreator: eth(state.creatorOwed),
      paidToCreator: eth(share.totalCreatorFees - share.creatorOwed),
      // backingPerToken is wei per whole token, so a million tokens back a million times that.
      "backing/1M tokens": eth(state.backingPerToken * 1_000_000n) });
  }
  check(problems.length === 0, `${label} at block ${t.blockNumber}`, problems.join("; "));
}
if (rows.length) console.table(rows);

// 3 ------------------------------------------------------------------------
const from = latest - RECENT + 1n;
console.log(`\n3. The last ${RECENT} blocks (${from} to ${latest})`);
const recent = await ufg.findLaunches(from, latest, { step: STEP, concurrency: 4 });
const tally = (status) => recent.filter((l) => l.status === status).length;
console.log(`  ${recent.length} UFG launches: ${["deployed", "waiting", "blocked", "unknown"].map((s) => `${tally(s)} ${s}`).join(", ")}`);
for (const l of recent) {
  console.log(`    ${l.status.padEnd(8)} ${l.token}  ${l.reason}${l.overdue ? `  OVERDUE: waited ${l.waitedSeconds} s, redirect delay ${l.redirectDelay} s` : ""}`);
}
// A launch must get its treasury within Pons's redirect delay.
check(recent.every((l) => l.status !== "waiting" || l.overdue !== true), "no waiting launch is past Pons's redirect delay");
check(recent.every((l) => l.status !== "deployed" || l.registration), "every deployed launch has a registration");
check(recent.every((l) => l.plan?.action !== "skip" || l.plan.code !== "LOCAL_PREDICTION_MISMATCH"), "no launch is left unsearched by a router code mismatch");

console.log(`\n${failures === 0 ? "All checks passed." : `${failures} check(s) failed.`}`);
process.exit(failures === 0 ? 0 : 1);
