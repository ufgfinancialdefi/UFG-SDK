import { type Address, defineChain } from "viem";

export const robinhoodChain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } },
  blockExplorers: { default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" } },
});

export type UfgAddresses = {
  /** The Pons V3 launch factory (a UUPS proxy). */
  ponsFactory: Address;
  /** `UFGFactoryV3`, the UFG factory for Pons V3 coins. */
  ufgFactory: Address;
};

/** Deployed addresses by chain id. Chain 4663 is the default. */
export const ADDRESSES: Record<number, UfgAddresses> = {
  [robinhoodChain.id]: {
    ponsFactory: "0x134216dE473810945cD63d6c874e7a5c42E64ced",
    // Deployed 2026-12-13 in block 136729488, tx 0x7d77c41fbb22453bdb86084273284377ca8a87bb7d8c6bddf8bff4119807bd47.
    // Platform share 5 bps of volume.
    ufgFactory: "0x1Ca41a3a68A7E0B2cB5b7B4D03217CE2Acbe60C0",
  },
};

/**
 * The Pons fee escrow and default hook on chain 4663, which the UFG factory read from
 * Pons at its deployment and accepts for good. For checks and tests only: before a
 * launch the SDK reads the live values from Pons and compares them with the factory's
 * own `PONS_ESCROW()` and `PONS_HOOK()`.
 */
export const PONS_REFERENCE = {
  feeEscrow: "0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C",
  defaultHook: "0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc",
} as const satisfies Record<string, Address>;

/** The highest exit fee the factory accepts. 2,000 bps is 20%. */
export const MAX_EXIT_FEE_BPS = 2_000;

/** The factory takes the exit fee in steps of 10 bps (0.1%). */
export const EXIT_FEE_STEP_BPS = 10;

/** The highest creator share the factory accepts. 9,000 bps is 90%, so the treasury always gets at least 10%. */
export const MAX_CREATOR_BPS = 9_000;

/** The factory takes the creator share in steps of 100 bps (1%). */
export const CREATOR_STEP_BPS = 100;
