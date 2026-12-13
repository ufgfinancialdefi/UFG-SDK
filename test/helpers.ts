import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import {
  type Abi, type Address, type Chain, type Hex, type PublicClient, type WalletClient,
  createPublicClient, createWalletClient, defineChain, http,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
// UFGFactoryV3, its mocks and Uniswap v4's test swap router. scripts/sync-abis.mjs writes it.
import contracts from "./fixtures/contracts.json" with { type: "json" };

export const fixtures = contracts as Record<keyof typeof contracts, { abi: Abi; bytecode: Hex }>;

// Anvil's default accounts.
const MNEMONIC = "test test test test test test test test test test test junk";

export type Anvil = {
  url: string;
  chain: Chain;
  publicClient: PublicClient;
  /** creator, buyer, stranger, keeper */
  wallets: WalletClient[];
  rpc: (method: string, params?: unknown[]) => Promise<unknown>;
  walletFor: (address: Address) => Promise<WalletClient>;
  /**
   * Re-forks at the latest block, in place. The public Robinhood RPC serves
   * state only for its last 5,000 to 10,000 blocks, about 8 to 17 minutes; a
   * fork older than that cannot fetch the state it has not cached, and its
   * calls stall or revert. A long suite re-forks before each test.
   */
  refork: () => Promise<void>;
  stop: () => void;
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/** Starts anvil, optionally forking `forkUrl`, and waits until it answers. */
export async function startAnvil(options: { forkUrl?: string; forkBlock?: bigint } = {}): Promise<Anvil> {
  const port = await freePort();
  const args = ["--port", String(port), "--silent"];
  if (options.forkUrl) args.push("--fork-url", options.forkUrl);
  if (options.forkBlock) args.push("--fork-block-number", String(options.forkBlock));
  const child: ChildProcess = spawn("anvil", args, { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;

  const rpc = async (method: string, params: unknown[] = []) => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const body = await response.json() as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  };

  let chainId = 0;
  for (let attempt = 0; ; ++attempt) {
    try { chainId = Number(await rpc("eth_chainId")); break; } catch (error) {
      if (attempt > 300 || child.exitCode !== null) { child.kill(); throw new Error(`anvil did not start: ${error}`); }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const chain = defineChain({ id: chainId, name: "anvil", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } } });
  const watchdog = process.env.FORK_DEBUG ? startWatchdog(rpc) : undefined;
  const transport = http(url, { timeout: 120_000, fetchFn: watchdog?.fetch });
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 50 }) as PublicClient;
  const wallets = [0, 1, 2, 3].map((addressIndex) => createWalletClient({ chain, transport, account: mnemonicToAccount(MNEMONIC, { addressIndex }) }));
  const prepareFork = async () => {
    // On a live chain anvil's public default accounts carry EIP-7702 delegations from sweeper
    // bots, which forward any ETH they receive. Clear them on the fork.
    for (const wallet of wallets) await rpc("anvil_setCode", [wallet.account.address, "0x"]);
    // The forked Robinhood block has no blob gas in its header, and anvil refuses calls against
    // it ("Excess blob gas not set"). One local block fixes that.
    await rpc("evm_mine");
  };
  if (options.forkUrl) await prepareFork();
  const refork = async () => {
    if (!options.forkUrl) throw new Error("refork needs a fork");
    // The public RPC rate-limits bursts (HTTP 429). Wait and try again, a few times.
    for (let attempt = 0; ; ++attempt) {
      try {
        await rpc("anvil_reset", [{ forking: { jsonRpcUrl: options.forkUrl } }]);
        await prepareFork();
        return;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((r) => setTimeout(r, 15_000 * (attempt + 1)));
      }
    }
  };
  const walletFor = async (address: Address): Promise<WalletClient> => {
    await rpc("anvil_impersonateAccount", [address]);
    await rpc("anvil_setBalance", [address, "0x56BC75E2D63100000"]);
    return createWalletClient({ chain, transport, account: address });
  };
  return { url, chain, publicClient, wallets, rpc, walletFor, refork, stop: () => { watchdog?.stop(); child.kill(); } };
}

/**
 * With FORK_DEBUG set: logs every call to anvil that takes over 20 s, and every
 * 20 s whether anvil still answers and what its pool holds. For finding where
 * a fork test stalls.
 */
function startWatchdog(rpc: (method: string, params?: unknown[]) => Promise<unknown>) {
  const started = Date.now();
  const at = () => `${((Date.now() - started) / 1000).toFixed(0)}s`;
  const pending = new Map<number, { method: string; params: string; since: number; sent?: string }>();
  let next = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const calls = (Array.isArray(body) ? body : [body]) as { method: string; params?: unknown[] }[];
    const id = ++next;
    pending.set(id, { method: calls.map((c) => c.method).join(","), params: JSON.stringify(calls[0]?.params ?? []).slice(0, 120), since: Date.now() });
    try {
      const response = await fetch(input, init);
      if (calls[0]?.method === "eth_sendRawTransaction") {
        const text = await response.clone().text();
        console.log(`[watchdog ${at()}] sent ${text.slice(0, 120)}`);
      }
      return response;
    } finally {
      const call = pending.get(id)!;
      const ms = Date.now() - call.since;
      if (ms > 20_000) console.log(`[watchdog ${at()}] ${call.method} took ${(ms / 1000).toFixed(0)}s ${call.params}`);
      pending.delete(id);
    }
  }) as typeof fetch;
  const timer = setInterval(async () => {
    const slow = [...pending.values()].filter((c) => Date.now() - c.since > 20_000);
    if (!slow.length) return;
    for (const c of slow) console.log(`[watchdog ${at()}] still waiting ${((Date.now() - c.since) / 1000).toFixed(0)}s on ${c.method} ${c.params}`);
    const t = Date.now();
    try {
      const [block, pool] = await Promise.all([rpc("eth_blockNumber"), rpc("txpool_status")]);
      console.log(`[watchdog ${at()}] anvil answers in ${Date.now() - t}ms: block ${Number(block)}, pool ${JSON.stringify(pool)}`);
    } catch (error) {
      console.log(`[watchdog ${at()}] anvil did not answer: ${String(error).slice(0, 120)}`);
    }
  }, 20_000);
  return { fetch: fetchFn, stop: () => clearInterval(timer) };
}

/** Deploys a fixture contract and returns its address. */
export async function deploy(env: Anvil, name: keyof typeof fixtures, args: readonly unknown[] = [], wallet: WalletClient = env.wallets[3]): Promise<Address> {
  const { abi, bytecode } = fixtures[name];
  const hash = await wallet.deployContract({ abi, bytecode, args, account: wallet.account!, chain: env.chain });
  const receipt = await env.publicClient.waitForTransactionReceipt({ hash });
  return receipt.contractAddress!;
}

/** Expects `promise` to reject with a UfgError carrying `code`. */
export async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    if ((error as { code?: string }).code === code) return;
    throw new Error(`expected ${code}, got ${(error as { code?: string }).code ?? ""}: ${(error as Error).message}`);
  }
  throw new Error(`expected ${code}, but it succeeded`);
}
