import { parseAbi } from "viem";

/**
 * The slice of the Pons V3 launch factory the SDK uses. Pons V3 has no bonding
 * curve: `launchTokenInstant` puts the whole supply in a Uniswap v4 pool. Both
 * overloads take TokenParams first, and the salt is its last field; the second
 * names a hook. The SDK sends the five-argument one (the default hook), decodes
 * both, and scans for `TokenLaunchedInstant`. In the launch record `curve` is
 * the zero address and `phase` is 2 from the first block. `feeEscrow()` is also
 * the getter of a Pons hook.
 *
 * Written by hand: the UFG interface declares only the five-argument launch and
 * no events. A unit test compares the shared functions with the compiled interface.
 */
export const ponsLaunchAbi = parseAbi([
  "struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }",
  "struct TokenParams { string name; string symbol; string logo; string description; Socials socials; address creatorFeeRecipient; uint16 creatorTaxBps; bool buybackEnabled; bytes32 expectedEconomics; bytes32 salt; }",
  "struct LaunchedToken { address token; address curve; address deployer; address creatorFeeRecipient; address pairToken; uint256 graduationThreshold; uint24 poolFee; int24 tickSpacing; uint16 creatorTaxBps; bool buybackEnabled; uint8 phase; uint256 sweptQuote; uint256 sweptTokens; uint256 sweptAt; bool exists; }",
  "struct FeePolicySnapshot { address protocolFeeRecipient; uint16 protocolFeeShareBps; uint16 buybackBurnBps; uint16 hookFeeBps; uint16 maxInternalPriceImpactBps; uint64 buybackVestingSeconds; }",
  "function launchTokenInstant(TokenParams params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut) payable returns (address token, uint256 positionId)",
  "function launchTokenInstant(TokenParams params, uint256 launchConfigId, address pairToken, uint256 devBuyQuote, uint256 minDevBuyOut, address hook) payable returns (address token, uint256 positionId)",
  "event TokenLaunchedInstant(address indexed token, address indexed deployer, address indexed pairToken, uint256 launchConfigId, uint256 positionId, int24 startTick)",
  "event LaunchHook(address indexed token, address indexed hook)",
  "function hookOf(address token) view returns (address)",
  "function defaultHook() view returns (address)",
  "function feeEscrow() view returns (address)",
  "function launchFee() view returns (uint256)",
  "function canLaunch(address launcher) view returns (bool)",
  "function previewLaunchEconomics(uint256 id, address pairToken) view returns (bytes32)",
  "function getLaunchedToken(address token) view returns (LaunchedToken)",
  "function getLaunchFeePolicy(address token) view returns (FeePolicySnapshot)",
  "function creatorFeeRedirectDelay() view returns (uint256)",
]);
