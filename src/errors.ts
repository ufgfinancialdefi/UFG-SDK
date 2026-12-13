export type UfgErrorCode =
  | "BAD_EXIT_FEE"
  | "BAD_CREATOR_SHARE"
  | "BAD_SLIPPAGE"
  | "BAD_DEV_BUY"
  | "NO_WALLET"
  | "NO_FACTORY"
  | "CANNOT_LAUNCH"
  | "PONS_INCOMPATIBLE"
  | "NOT_A_LAUNCH"
  | "NOT_A_UFG_LAUNCH"
  | "BUYBACK_ON"
  | "ALREADY_DEPLOYED"
  | "RESCUED"
  | "WRONG_HOOK"
  | "NOT_CREATOR"
  | "CREATOR_REJECTS"
  | "BAD_RECIPIENT"
  | "LOCAL_PREDICTION_MISMATCH"
  | "NO_TREASURY"
  | "ZERO_PAYOUT"
  | "WOULD_REVERT"
  | "TX_REVERTED";

/** Every error the SDK throws on purpose. `code` is stable; the message is for people. */
export class UfgError extends Error {
  constructor(readonly code: UfgErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "UfgError";
  }
}
