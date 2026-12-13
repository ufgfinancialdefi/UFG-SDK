import {
  type Abi, type Account, type Address, type Hex, type PublicClient, type TransactionReceipt, type WalletClient,
  BaseError, ContractFunctionRevertedError,
} from "viem";
import { UfgError } from "./errors.js";

export type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; value?: bigint; gas?: bigint };

/** The wallet's account, and a `send` that simulates a call, sends it from that account and waits for it. */
export function createSender(publicClient: PublicClient, walletClient?: WalletClient) {
  function account(): Account {
    if (!walletClient?.account) throw new UfgError("NO_WALLET", "this call sends a transaction; pass a walletClient with an account");
    return walletClient.account;
  }

  async function send(call: Call, onSent?: (hash: Hex) => void | Promise<void>): Promise<{ hash: Hex; receipt: TransactionReceipt; result: unknown }> {
    const from = account();
    let request, result;
    try {
      ({ request, result } = await publicClient.simulateContract({ ...call, account: from } as Parameters<PublicClient["simulateContract"]>[0]));
    } catch (error) {
      throw new UfgError("WOULD_REVERT", `${call.functionName} would revert: ${firstLine(error)}`, { cause: error });
    }
    const hash = await walletClient!.writeContract({ ...request, chain: walletClient!.chain ?? publicClient.chain ?? null } as Parameters<WalletClient["writeContract"]>[0]);
    await onSent?.(hash);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new UfgError("TX_REVERTED", `${call.functionName} reverted in ${hash}`, { hash });
    return { hash, receipt, result };
  }

  return { account, send };
}

/** The custom error name a contract reverted with, such as `PaymentFailed`, when the ABI in the call knew it. */
export function revertName(error: unknown): string | undefined {
  const found = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError) : undefined;
  return found instanceof ContractFunctionRevertedError ? found.data?.errorName : undefined;
}

export function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split("\n")[0];
}
