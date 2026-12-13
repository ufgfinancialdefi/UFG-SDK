# @ufgfinancialdefi/sdk

`@ufgfinancialdefi/sdk` is a TypeScript library for `UFGFactoryV3`. It uses viem.
A site or a bot uses it to launch a Pons V3 coin with a UFG treasury.

The SDK also reads a treasury, collects its fees, redeems coins, rescues a coin,
and deploys a treasury for a launch that has none.

The SDK calls deployed contracts on Robinhood Chain (chain id 4663). These are
`UFGFactoryV3`, its routers and treasuries, and the Pons V3 launch factory.

## Names in this document

| Name | Meaning |
|---|---|
| factory | `UFGFactoryV3`. One contract. |
| router | `UFGLaunchFeeRouterV3`. The factory deploys one for each coin. It is the `creatorFeeRecipient` of the coin on Pons. |
| treasury | `UFGLaunchTreasuryV3`. The factory deploys one for each coin. It holds the reserve. |
| reserve | The amount of the quote asset that the treasury holds. |
| Pons factory | The Pons V3 launch factory. |
| escrow | The Pons fee escrow. It stores an amount of fees for each recipient. |
| hook | The Pons contract that computes the fees of each trade in a pool. |
| quote asset | The asset that the coin trades against: native ETH or an ERC-20. |
| creator fees | The fees that Pons assigns to the `creatorFeeRecipient` of a coin. |
| exit fee | The part of each redemption that the treasury does not transfer. It stays in the reserve. |
| creator share | The part of the creator fees, after UFG's share, that the router holds for the creator. |
| terms | The exit fee and the creator share of one coin, as a pair. |
| salt | A random 32-byte value. Pons and the factory compute addresses from it. |
| keeper | A program that deploys the treasury for a launch that has none. |

## How the factory works

1. **Predict.** `predictAddresses` computes a router address and a treasury
   address. It computes them from the creator, a salt and the terms. It deploys
   nothing.
2. **Launch.** The creator calls `launchTokenInstant` on the Pons factory. The
   call sets the predicted router as `creatorFeeRecipient`, sets `buybackEnabled`
   to false, and uses the same salt. Pons transfers the full supply to a
   Uniswap v4 pool. Pons V3 has no bonding curve.
3. **Deploy.** Any account calls `deployTreasury`. The factory checks the Pons
   record of the coin. Then it deploys the router and the treasury at the
   predicted addresses.

After that, the fees move in this order:

```text
pool          the hook holds the fees, in the quote asset
  -> escrow   the address in feeSweepOperator calls sweepPoolFees
  -> router   collect() or redeem() on the treasury calls claim() on the router
       -> pendingPlatformFees   the UFG fee, until releasePlatformFees()
       -> creatorOwed           the creator share, until releaseCreatorFees() or withdrawCreator(to)
       -> treasury              the remainder, as reserve
```

UFG's share is 5 bps (0.05%) of trading volume. The router subtracts that from
the creator fees and stores the UFG fee in `pendingPlatformFees`. The router
computes the creator share from the remainder and transfers the rest to the
treasury.

A holder calls `redeem` on the treasury. The treasury burns the coins. It
transfers a pro-rata part of the reserve, minus the exit fee, to the holder.

The values of the factory are immutable. No account can change a fee, a
recipient, or the code of the factory, a router or a treasury.

The Pons owner can call `setCreatorFeeRecipient` for a coin. After that call,
Pons assigns later creator fees to another address. The amount that the escrow
already stores for the router does not change. The reserve and redemptions do
not change. See [Recipient status](#recipient-status).

## The rules

The SDK applies these rules to every launch. A caller who calls the contracts
directly must follow them.

1. Use one random salt for the Pons launch and for the address prediction. The
   SDK generates the salt. The SDK accepts no salt from the caller for a new
   launch.
2. Set the predicted router as `creatorFeeRecipient`.
3. Set `buybackEnabled` to false.
4. Send the Pons launch from the creator's wallet. The factory checks that the
   Pons record stores the creator as `deployer`.
5. Set the exit fee from 0 to 2,000 bps (20%), in steps of 10 bps (0.1%).
6. Set the creator share from 0 to 9,000 bps (90%), in steps of 100 bps (1%).
   A value of 4000 is 40%.
7. Launch on the default hook of Pons. The factory stores one hook address in
   `PONS_HOOK`. `deployTreasury` reverts for a coin on another hook.

Rule 1 is the most important. The launch calldata contains the salt, and a
keeper reads the salt there. If a caller uses a different salt for the
prediction, only that caller has it. Then no other account can deploy the
treasury or rescue the coin.

## Install

Install the SDK from its GitHub repository. `viem` is a peer dependency.

```sh
npm install github:ufgfinancialdefi/UFG-SDK#v0.1.0 viem
```

`#v0.1.0` is a git tag. You can also use a branch name or a commit hash. npm
writes the exact commit to `package-lock.json`. The installed code changes only
when you run `npm update @ufgfinancialdefi/sdk` or install another tag.

The repository does not contain `dist/`. npm runs the `prepare` script, which
builds the package during the install.

## Setup

```ts
import { createPublicClient, createWalletClient, custom, http } from "viem";
import { createUfgClient, robinhoodChain } from "@ufgfinancialdefi/sdk";

const publicClient = createPublicClient({ chain: robinhoodChain, transport: http() });
const walletClient = createWalletClient({ chain: robinhoodChain, transport: custom(window.ethereum), account });

const ufg = createUfgClient({ publicClient, walletClient });
```

A read uses only `publicClient`. Chain 4663 is the default. `src/addresses.ts`
contains its addresses:

| Contract | Address |
|---|---|
| `UFGFactoryV3` | `0x1Ca41a3a68A7E0B2cB5b7B4D03217CE2Acbe60C0` (deployed 2026-12-13, block 136,729,488) |
| Pons factory (UUPS proxy) | `0x134216dE473810945cD63d6c874e7a5c42E64ced` |
| Escrow, in `PONS_ESCROW` on the factory | `0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C` |
| Hook, in `PONS_HOOK` on the factory | `0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc` |

To use another factory, pass its address:
`createUfgClient({ publicClient, walletClient, addresses: { ufgFactory } })`.
An `addresses` value replaces only the keys that it contains. On another chain,
pass `ponsFactory` also.

## Functions

| Function | What it does |
|---|---|
| `launchWithTreasury(coin, exitFeeBps, { creatorBps?, onLaunchSent? })` | Generates the salt, reads the predicted addresses, sends the Pons launch, waits for it, and sends `deployTreasury`. Returns the token, the router, the treasury, the factory and the transaction hashes. |
| `prepareLaunch(coin, exitFeeBps, { creator?, creatorBps? })` | Generates the salt and reads the predicted addresses. Returns the Pons launch as `request` and as `transaction`, and sends nothing. Returns `approval` for a first buy in an ERC-20. `creatorBps` defaults to 0. |
| `checkLaunchCompatibility()` | Checks that Pons still uses the hook and the escrow that the factory stores. Returns both addresses, or throws `PONS_INCOMPATIBLE`. |
| `deployFor(launchTxHash)` | Reads the salt from a Pons launch transaction, computes the terms, checks the Pons record, and sends `deployTreasury`. Any account can send it. |
| `planDeploy(launchTxHash)` | Returns what `deployFor` would do, and sends nothing: `{ action: "deploy", ... }` or `{ action: "skip", code, reason }`. |
| `readLaunch(txHash)` | Returns the salt, the recipient, the token and the creator of one launch transaction. |
| `findLaunches(from, to, { creator? })` | Returns each Pons launch in a block range that has a UFG router as recipient. Each launch has a `status`: `deployed`, `waiting`, `blocked` or `unknown`. |
| `getRedirectDelay()` | Reads `creatorFeeRedirectDelay()` on the Pons factory, in seconds. |
| `getRegistration(token)` | Reads `launches(token)` on the factory: creator, treasury, router. Returns `null` for a coin without a treasury. |
| `getRecipientStatus(token, { launchTxHash?, lookbackBlocks? })` | Returns `"pending"`, `"active"`, `"redirected"`, `"rescued"` or `"unknown"`. See [Recipient status](#recipient-status). |
| `isRescued(token)` | Returns true when `rescued(token)` is true and the coin has no treasury. |
| `findTreasuries(from, to)` | Returns the treasuries that the factory deployed in a block range, with the terms of each. |
| `getTreasury(token)` | Returns the reserve, `claimable`, the backing per coin, the effective supply, the exit fee, the creator share and `creatorOwed`. Returns `null` for a coin without a treasury. |
| `quoteRedeem(token, amount)` | Computes the amount that a redemption of `amount` coins transfers, after the exit fee. The amount includes `claimable`. |
| `redeem(token, amount, slippageBps, { to? })` | Sends an approval if the allowance is too low. Then sends `redeem` with a minimum amount. Returns the amount that the treasury transferred. |
| `getCollectable(token)` | Returns `claimable`, `pendingPlatformFees`, `creatorOwed` and the quote asset. |
| `collect(token)` | Sends `collect()` to the treasury. The treasury calls `claim()` on the router. Any account can send it. |
| `releasePlatformFees(token)` | Sends `releasePlatformFees()` to the router. The router transfers `pendingPlatformFees` to the revenue splitter. Any account can send it. |
| `getCreatorShare(token)` | Returns the creator, the creator share, `creatorOwed` and `totalCreatorFees`. |
| `releaseCreatorFees(token)` | Sends `releaseCreatorFees()` to the router. The router transfers `creatorOwed` to the creator. Any account can send it. |
| `withdrawCreator(token, to, { collectFirst? })` | Sends `withdrawCreator(to)` to the router. The router transfers `creatorOwed` to `to`. Only the creator can send it. |
| `collectAndRelease(token)` | Sends `collect`, then `releaseCreatorFees` when `creatorOwed` is above 0. Returns a failed release as `releaseError`. The collect stays valid. |
| `buildReleaseCreatorFees(token)`, `buildWithdrawCreator(token, to)` | Return the same two calls as `{ to, data }`, and send nothing. Use them for a Safe or a multisig. |
| `rescue(token, salt, exitFeeBps?, { creatorBps? })` | Sends `rescue` to the factory, for a coin that can never have a treasury. The factory deploys the router, which sets the creator as `creatorFeeRecipient`. Only the creator can send it. |

`claimable` is the value that `balanceOf(treasury)` on the router returns. It is
the amount that the next `claim()` transfers to the treasury.

`coin` contains the values that the creator enters in the launch form:

```ts
type CoinParams = {
  name: string; symbol: string; logo?: string; description?: string;
  socials?: { twitter?, telegram?, discord?, website?, farcaster? };
  creatorTaxBps: number;
  launchConfigId?: bigint; // default 0
  pairToken?: Address;     // the quote asset. Default: native ETH
  devBuyQuote?: bigint;    // the amount of the first buy, in the quote asset. Default 0
  minDevBuyOut?: bigint;   // the minimum number of coins from the first buy. Default 0
};
```

The package also exports the functions that the client uses: `predictRouter`,
`predictTreasury`, `readFactoryConfig`, `findTerms`, `candidateTerms`,
`decodeLaunchCalldata` and `findSaltCandidates`. It exports `checkExitFee`,
`checkCreatorShare`, `checkSlippage`, the limits of the terms, the ABIs and
`ADDRESSES`.

Each error that the SDK throws on purpose is a `UfgError`. Its `code` does not
change between versions:

| Code | Meaning |
|---|---|
| `BAD_EXIT_FEE`, `BAD_CREATOR_SHARE`, `BAD_SLIPPAGE`, `BAD_DEV_BUY`, `BAD_RECIPIENT` | An argument is out of range or not on an allowed step. |
| `NO_WALLET`, `NO_FACTORY` | The client has no wallet for a call that sends, or no address for this chain. |
| `CANNOT_LAUNCH` | `canLaunch(creator)` on the Pons factory returns false. |
| `PONS_INCOMPATIBLE` | Pons uses another hook or escrow than the factory stores. See [Checks before a launch](#checks-before-a-launch). |
| `NOT_A_LAUNCH`, `NOT_A_UFG_LAUNCH` | The transaction is not a Pons launch, or its recipient is not a predicted router of this creator. |
| `BUYBACK_ON`, `WRONG_HOOK`, `RESCUED`, `ALREADY_DEPLOYED` | The cause for which `deployFor` deploys no treasury. |
| `NOT_CREATOR`, `CREATOR_REJECTS` | The sender is not the creator of the coin, or the creator's address reverts on the payment. |
| `LOCAL_PREDICTION_MISMATCH` | The SDK and the factory compute different router addresses. See [ABIs](#abis). |
| `NO_TREASURY`, `ZERO_PAYOUT` | The coin has no treasury, or the redemption transfers 0. |
| `WOULD_REVERT`, `TX_REVERTED` | The simulation failed, or the transaction reverted. |

## Example: a site

The creator connects a wallet and signs two transactions: the launch, then the
deployment.

```ts
const result = await ufg.launchWithTreasury(
  { name: "My Coin", symbol: "MINE", logo, description, creatorTaxBps: 100 },
  500, // exit fee: 5%
  {
    creatorBps: 4_000, // creator share: 40%. The treasury receives 60%.
    // The SDK calls this when the wallet has sent the launch. Store the hash.
    // If the page closes before the deployment, deployFor(hash) deploys the treasury.
    onLaunchSent: (hash) => saveLaunch(hash),
  },
);
console.log(result.token, result.treasury);
```

If the deployment fails after the launch, `launchWithTreasury` throws a
`UfgError`. Its `details` contain the token, the salt and the launch hash. If a
keeper deployed the treasury first, `launchWithTreasury` returns without
`deployTxHash`.

Send `deployTreasury` directly after the launch. Before that call, the router
address has no code. If the Pons owner calls `setCreatorFeeRecipient` in that
period, the router cannot claim the amount in the escrow. See
[The redirect delay](#the-redirect-delay).

A site that sends transactions with its own code calls `prepareLaunch`. It
sends `prepared.request` unchanged from `prepared.creator`. Then it calls
`deployFor` with the launch hash.

### The first buy

`coin.devBuyQuote` is an amount of the quote asset. The creator spends it on a
buy in the launch transaction. Pons names this the dev buy.

| Quote asset | Value of the launch transaction | Approval |
|---|---|---|
| Native ETH | launch fee + `devBuyQuote` | None. |
| An ERC-20 | launch fee | The creator approves the Pons factory for `devBuyQuote` before the launch. |

`prepareLaunch` returns the approval as `approval`, with a `request` and a
`transaction`. `launchWithTreasury` sends the approval first when the allowance
is lower than `devBuyQuote`. It returns the hash as `approveTxHash`.

### Checks before a launch

The factory stores one hook address in `PONS_HOOK` and one escrow address in
`PONS_ESCROW`. Both are immutable. `prepareLaunch` checks four conditions before
it builds a launch:

1. `defaultHook()` on the Pons factory equals `PONS_HOOK()` on the factory.
2. `feeEscrow()` on the Pons factory equals `PONS_ESCROW()` on the factory.
3. `feeEscrow()` on that hook equals `PONS_ESCROW()` on the factory.
4. `PONS_FACTORY()` on the factory equals the Pons factory in `addresses`.

If a condition is false, or a read fails, `prepareLaunch` throws
`PONS_INCOMPATIBLE`. A coin that launches in that state can never have a
treasury. `error.details.check` is `defaultHook`, `factoryEscrow`, `hookEscrow`,
`ponsFactory` or `unreadable`.

A site calls `checkLaunchCompatibility()` before it shows the launch form. If
the call throws, disable only the launch. Reads, `collect` and `redeem` do not
use these checks.

## Example: a bot

```ts
// Read only: show the treasury of a coin in a chat.
const state = await ufg.getTreasury(token);
if (state) reply(`Backing: ${formatEther(state.backingPerToken)} ETH per coin, exit fee ${state.exitFeeBps / 100}%`);

// The bot launches from its own wallet.
const result = await ufg.launchWithTreasury({ name, symbol, creatorTaxBps: 100 }, 200);
```

A bot that launches from one wallet is the creator of each coin that it
launches. The factory stores that wallet as the creator. The router transfers
the creator share to that wallet. Only that wallet can call `rescue` for those
coins.

## Example: a keeper

```ts
const keeper = createUfgClient({ publicClient, walletClient: keeperWallet });
for (const launch of await keeper.findLaunches(from, to)) {
  if (launch.overdue !== false && launch.status !== "deployed") alert(launch);
  if (launch.status === "waiting") await keeper.deployFor(launch.txHash);
}
```

A second keeper program runs one time each day. For each treasury from
`findTreasuries`, it calls `collectAndRelease` when `claimable` is above a
minimum amount. Then it calls `releasePlatformFees` when `pendingPlatformFees`
is above that amount. For a coin that no holder redeems, no other account sends
these calls.

`findLaunches` returns each launch with a `status`:

| Status | Meaning |
|---|---|
| `deployed` | The coin has a treasury. `registration` contains its addresses. |
| `waiting` | `deployFor(txHash)` can deploy the treasury now. `plan` contains the terms and the addresses. |
| `blocked` | `deployFor` deploys no treasury. `plan.code` is `BUYBACK_ON`, `WRONG_HOOK`, `RESCUED` or `WOULD_REVERT`. |
| `unknown` | The SDK cannot read the salt or compute the terms. `reason` contains the cause. |

A launch is `unknown` in three cases:

- A contract sent the launch, and its calldata does not contain the recipient.
  Only the sender has the salt.
- The recipient changed after the launch. The launch calldata contains no salt
  for the new recipient.
- `plan.code` is `LOCAL_PREDICTION_MISMATCH`. See [ABIs](#abis).

`findLaunches` reads the `TokenLaunchedInstant` events of the Pons factory. It
excludes a launch when the recipient is the creator, a contract, or a wallet
that has sent a transaction. Such a launch is not a UFG launch.

A Safe or a smart account sends a launch through its own contract. The calldata
of that transaction still contains the `TokenParams` struct.
`findSaltCandidates` finds the recipient in the calldata and reads the salt
four words after it. The SDK then computes the router address from that salt
and compares it with the recipient.

`findLaunches` stores no state. Run it on the blocks of the last hours each
time. If a second keeper sends the same deployment, its simulation fails with
`ALREADY_DEPLOYED`. That keeper sends no transaction.

The SDK computes the terms without an RPC call. For a launch that is not a UFG
launch, it sends four reads: the Pons record, `launches(token)`, the code of the
recipient and its nonce. The public Robinhood RPC returns the events of 200,000
blocks in one call. `step` defaults to 50,000 blocks.

### The redirect delay

`creatorFeeRedirectDelay()` on the Pons factory returns a number of seconds.
After that time from the launch, the Pons owner can call
`setCreatorFeeRecipient` for the coin. If the owner calls it before the
treasury exists, the router cannot claim the amount that the escrow stores for
it. A keeper must deploy the treasury before the delay ends.

The delay was 3,600 seconds on 2026-12-13. The Pons owner can change it. The
lowest value is 0.

`findLaunches` adds these fields to each launch without a treasury:

| Field | Meaning |
|---|---|
| `launchedAt` | The timestamp of the launch block, in seconds. |
| `waitedSeconds` | The seconds from the launch block to the latest block. |
| `redirectDelay` | The delay that Pons returned during the scan. The SDK omits it when the read fails. |
| `overdue` | True when `waitedSeconds` is equal to or above `redirectDelay`. The SDK omits it when the read fails. Send an alert in that case also. |

`getRedirectDelay()` reads the delay. Use it to send an alert when the Pons
owner changes the delay.

## Creator share

The creator sets the creator share at launch, from 0% to 90% in steps of 1%.
The router computes it from the creator fees that remain after UFG's share. The
treasury receives the rest.

The factory computes the router address from the terms. So the recipient that
the creator sets on Pons fixes the terms. `deployTreasury` reverts for other
terms.

`claim()` transfers nothing to the creator. So the creator's address cannot
cause `claim()` to revert. The creator share moves in these steps:

1. `collect` or `redeem` calls `claim()`. The router adds the UFG fee to
   `pendingPlatformFees` and adds the creator share to `creatorOwed`. It
   transfers the rest to the treasury.
2. Any account calls `releaseCreatorFees`. The router transfers `creatorOwed` to
   the creator. A keeper does this with `collectAndRelease`.
3. The creator can call `withdrawCreator(token, to)` instead. The router
   transfers `creatorOwed` to `to`. Use it when the creator's address cannot
   receive the payment. In that case `releaseCreatorFees` fails with
   `CREATOR_REJECTS`.

The backing and the redemption quote include only the amount for the treasury.
`balanceOf` on the router subtracts the UFG fee and the creator share.

## Recipient status

`getRecipientStatus(token)` returns one of five values. It reads the router
address from `launches(token)` on the factory. It uses no router address from
the caller.

| Status | Condition |
|---|---|
| `"active"` | A valid Pons record stores the router as `creatorFeeRecipient`. |
| `"redirected"` | A valid Pons record stores another address as `creatorFeeRecipient`. |
| `"rescued"` | The coin has no treasury, and `rescued(token)` on the factory is true. |
| `"pending"` | The coin has no treasury, the Pons record is valid, and the launch is a UFG launch. |
| `"unknown"` | Each other case. Examples: a read fails, the Pons record is not valid, or the SDK cannot find the launch. |

A Pons record is valid when `exists` is true and `token` equals the token in
the call. A launch is a UFG launch when its recipient equals a predicted router.
The SDK computes that router from the creator, the launch salt and allowed
terms.

The SDK also reads `isRecipient()` on the router. If that result contradicts
the Pons record, or the call fails, the SDK returns `"unknown"`. The SDK returns
`"redirected"` only from a valid Pons record.

A change of the recipient does not change the reserve. `getTreasury` and
`redeem` do not use the status. `"active"` describes the current record only.
The Pons owner can change the recipient later. Fees reach the escrow only when
the `feeSweepOperator` address calls `sweepPoolFees`.

For `"pending"`, the SDK reads the launch transaction, because only its calldata
contains the salt. Pass `launchTxHash` if the site stored it in `onLaunchSent`.
Without it, the SDK searches the last `lookbackBlocks` blocks for the launch
event. The default is 200,000 blocks, about five hours. For an older launch
without a treasury, the SDK returns `"unknown"` unless you pass the hash.

A UFG launch with `buybackEnabled` true can never have a treasury. The SDK
returns `"pending"` for it until the creator calls `rescue`. `planDeploy`
returns the cause.

One coin can have a treasury and also `rescued(token)` true. This occurs in two
steps. The Pons owner sets another predicted router of the same creator as
recipient. Then the creator calls `rescue` with the salt of that router.

The SDK reads `launches(token)` first in each function. For that coin,
`findLaunches` returns `deployed` and `planDeploy` returns `ALREADY_DEPLOYED`.
`getRecipientStatus` returns `"redirected"` and `isRescued` returns false.

## How it works

- **Terms.** The factory computes the router address from the terms, but the
  launch transaction does not contain them. `findTerms` computes the router
  address for each of the 18,291 allowed pairs, the most common pairs first. It
  uses the creation code of the router and sends no RPC call for a pair. When
  an address equals the recipient, the SDK checks that pair with
  `predictAddresses` on the factory.
- **Local prediction.** `readFactoryConfig` checks one time that the SDK and the
  factory compute the same router address. If the addresses differ, `findTerms`
  throws `LOCAL_PREDICTION_MISMATCH`.
- **Token.** Pons emits `TokenLaunchedInstant` with the token address. The SDK
  reads the event from the launch receipt. It uses the token only when the Pons
  factory has a record of it.
- **Addresses.** A launch always uses the router and treasury addresses that
  `predictAddresses` returns. `predictRouter` and `predictTreasury` compute the
  same addresses without an RPC call. The factory deploys each treasury with the
  zero address as `LOCKER`. The effective supply is the total supply minus the
  balance of the dead address.
- **Quotes.** `quoteRedeem` and `getTreasury` in the SDK include `claimable`.
  `redeem` on the treasury calls `claim()` before it transfers, so the SDK quote
  equals the payment. `quoteRedeem` on the treasury contract includes only the
  reserve. No quote includes the fees in the pool before `sweepPoolFees`
  transfers them to the escrow.
- **Gas.** The treasury calls `claim()` in a `try` block. With the gas limit of
  a normal estimate, `claim()` can fail for lack of gas while `collect`
  succeeds. In that case `collect` transfers nothing. The SDK estimates the gas
  of `claim()` and sets the gas limit of `collect` from it.
- **Gas in a redemption.** After `claim()`, `redeem` burns coins and transfers
  the payment. Those steps use more gas, so a normal estimate is sufficient. If
  `claim()` still fails, the result of `redeem` has `feeClaimFailed` set to
  true.

## ABIs

| File | Contents | Source |
|---|---|---|
| `src/abis/ufg.ts` | The ABIs of `UFGFactoryV3`, `UFGLaunchFeeRouterV3`, `UFGLaunchTreasuryV3` and the Pons interface of the factory. Also `routerCreationCode` and `treasuryCreationCode`. | `npm run sync-abis` writes it. |
| `src/abis/pons.ts` | `ponsLaunchAbi`: both `launchTokenInstant` overloads, the launch events and the Pons views that the SDK reads. | A person writes it. The Pons interface of the factory has one overload and no events. A unit test compares the two files. |

`sync-abis` reads the compiled contracts from a Hardhat project that contains
the `UFG-factory-v3` folder. Run `npx hardhat compile` in that project. Then
pass its path:

```sh
npm run sync-abis -- <path to the contracts repository>
```

The script also writes the contract build for the tests,
`test/fixtures/contracts.json`.

The creation code of a router must come from the build that deployed the
factory. Line endings in the source change the metadata hash of the bytecode. A
build from another checkout then computes other addresses. `ufg.ts` contains the
creation codes of the deployed factory. To read them from the deploying build:

```sh
npm run sync-abis -- <path to the contracts repository> --router-build <path to UFGLaunchFeeRouterV3.json> --treasury-build <path to UFGLaunchTreasuryV3.json>
```

`--router-build` replaces `routerCreationCode`. `findTerms` uses that code.
`--treasury-build` replaces `treasuryCreationCode`. Only `predictTreasury` uses
that code. Each option rejects an artifact of another contract. Neither option
changes the test fixture, so the tests deploy a factory that matches the
fixture.

After a sync, `readFactoryConfig(...).localPrediction` must be `true` for the
deployed factory. `npm run live-check` checks it. It also compares the router
and treasury addresses with the factory for six pairs of terms.

## Tests

```sh
npm run typecheck
npm test            # unit tests: salt, calldata, address prediction, terms, ABIs. No chain.
npm run test:local  # each function on a local anvil chain, with the factory and the Pons mocks.
npm run test:fork   # each function on an anvil fork of chain 4663, with the deployed Pons contracts.
npm run live-check  # read only: the built SDK and the deployed factory on the live chain.
```

The local tests and the fork tests require `anvil` from Foundry on the PATH. No
test sends a transaction to Robinhood Chain.

The fork tests run these actions on a fork:

- launch and deploy,
- a buy and a sell in the pool,
- `sweepPoolFees` from the `feeSweepOperator` address,
- collect, release and redeem,
- `setCreatorFeeRecipient` from the Pons owner address,
- rescue,
- the keeper functions for both `launchTokenInstant` overloads.

The fork tests use ETH and USDG as quote assets. Most fork tests deploy a
factory on the fork. One test uses the deployed factory and the revenue
splitter, with the default addresses.

The public RPC stores state for its last 5,000 to 10,000 blocks only. That is
about 8 to 17 minutes. An older fork cannot read state that anvil has not
cached, and its calls stop or revert. So each fork test starts a new fork at
the latest block.

The test files run in sequence. If the RPC limits the request rate, the test
helper starts the new fork again. With an archive RPC, set
`ROBINHOOD_FORK_RPC_URL` and `ROBINHOOD_FORK_BLOCK`. Set `FORK_DEBUG=1` to log
each anvil call that is longer than 20 seconds.

Three facts about the fork tests:

- **Random salts.** Each fork launch uses a salt that the SDK generates. A fixed
  salt from a public anvil account can equal the salt of a Pons launch on the
  live chain. Then the launch reverts with `FailedDeployment`.
- **Default accounts.** On Robinhood Chain, the public anvil accounts have
  EIP-7702 delegations. The delegate code transfers each ETH amount that an
  account receives to another address. The test helper removes that code on the
  fork.
- **Snipe tax.** Pons adds a tax to each buy in the first seconds after a
  launch. The tests advance the block time before they trade.

The mock Pons factory has no `creatorFeeRedirectDelay()`. The local tests
return a value for that call. The fork tests read it from the Pons factory.

## License

The license is MIT. See [LICENSE](LICENSE).
