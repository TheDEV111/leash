import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, deserializeAddress, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../contract.js";
import { resolveNetwork, waitForTx } from "../node.js";
import { chainTime, LeashClient } from "./client.js";
import type { SessionState } from "./datum.js";
import type { LeashDeployment } from "./scripts.js";

// End-to-end Leash scenario on a local Yaci devnet: an owner creates a Leash
// wallet for an agent, the agent pays a merchant within its limits, and every
// attack a compromised agent could try is refused by the validators. Runs only
// when a devnet is up (INDEXER_URL) and the blueprint is bundled; skips
// otherwise, like the scaffold's integration test.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

/** Faucet top-up (ADA), retried: the devnet faucet can briefly lose a race for its own UTxO. */
async function topup(provider: YaciProvider, address: string, ada: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (e) {
      if (attempt >= 5) throw e;
      await wait(2_000 * attempt);
    }
  }
}

async function brewWallet(provider: YaciProvider): Promise<{ wallet: MeshWallet; address: string; keyHash: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

(canRun ? describe : describe.skip)("Leash on a Yaci devnet", () => {
  it("lets the agent spend within its leash and refuses every escape", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const owner = await brewWallet(provider);
    const agent = await brewWallet(provider);
    const merchant = await brewWallet(provider);
    const attacker = await brewWallet(provider);

    // Yaci topup is in ADA. Small UTxOs double as collateral.
    for (const amount of ["10", "5000", "5000"]) await topup(provider, owner.address, amount);
    for (const amount of ["10", "100"]) await topup(provider, agent.address, amount);
    await poll(() => provider.fetchAddressUTxOs(owner.address), (u) => u.length >= 3);
    await poll(() => provider.fetchAddressUTxOs(agent.address), (u) => u.length >= 2);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
      },
      provider,
    );

    const bigUtxos = async () =>
      (await provider.fetchAddressUTxOs(owner.address)).filter(
        (u) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity) > 1_000n * ADA,
      );
    const [settingsSeed] = await bigUtxos();

    const draft: LeashDeployment = {
      networkId: 0,
      ownerKeyHash: owner.keyHash,
      agentKeyHash: agent.keyHash,
      agentAddress: agent.address,
      ownerAddress: owner.address,
      settingsSeed: settingsSeed!.input,
      settingsApplyDelay: 0,
      walletSeed: settingsSeed!.input, // replaced once Settings is launched
      periodMs: 86_400_000,
      periodCap: Number(100n * ADA),
      merchants: [merchant.address],
    };
    const ownerClient = (d: LeashDeployment) =>
      new LeashClient({ provider, network, wallet: owner.wallet, deployment: d });

    const submit = async (built: BuiltTx, watch?: string) => {
      await built.sign();
      try {
        await built.submit();
      } catch (e) {
        const { inspect } = await import("node:util");
        console.error("SUBMIT FAILED", inspect(e, { depth: 8 }));
        throw e;
      }
      await waitForTx(provider, built.txHash, watch);
      return built.txHash;
    };

    // 1. Owner launches Settings (members = owner + agent, threshold 1).
    await submit(await ownerClient(draft).launchSettings());

    // 2. Owner mints the Smart wallet with an agent session, then funds it.
    const [walletSeed] = await bigUtxos();
    const deployment = { ...draft, walletSeed: walletSeed!.input };
    const ownerLeash = ownerClient(deployment);
    const now = await chainTime(provider);
    const session: SessionState = {
      agent: agent.keyHash,
      expiresAt: now + 3_600_000,
      perTxCap: 10n * ADA,
      budget: 25n * ADA,
      spent: 0n,
      version: 0,
    };
    const walletAddress = ownerLeash.scripts.walletAddress;
    await submit(await ownerLeash.mintWallet(session), walletAddress);
    await submit(await ownerLeash.deposit(200n * ADA), walletAddress);
    expect((await ownerLeash.state()).session).toEqual(session);

    const agentLeash = new LeashClient({ provider, network, wallet: agent.wallet, deployment });
    const agentPay = (to: string, ada: bigint) => agentLeash.pay(to, ada * ADA, agent.keyHash);

    // 3. Agent pays an allowed merchant within limits: accepted and recorded.
    await submit(await agentPay(merchant.address, 5n), walletAddress);
    expect((await ownerLeash.state()).session.spent).toBe(5n * ADA);

    // 4. Escapes a compromised agent might try: all refused by the validators.
    await expect(agentPay(merchant.address, 11n), "over per-tx cap").rejects.toThrow();
    await expect(agentPay(attacker.address, 5n), "recipient not allowed").rejects.toThrow();
    await expect(agentPay(agent.address, 5n), "paying itself").rejects.toThrow();

    // 5. Spend up to the budget, then be refused.
    await submit(await agentPay(merchant.address, 10n), walletAddress);
    await submit(await agentPay(merchant.address, 10n), walletAddress);
    expect((await ownerLeash.state()).session.spent).toBe(25n * ADA);
    await expect(agentPay(merchant.address, 1n), "over session budget").rejects.toThrow();

    // 6. Kill switch: owner revokes; even a tiny agent payment is refused.
    await submit(
      await ownerLeash.setSession({ ...session, spent: 25n * ADA, budget: 50n * ADA }),
      walletAddress,
    );
    await submit(await agentPay(merchant.address, 1n), walletAddress);
    expect((await ownerLeash.state()).session.version).toBe(1);
    await submit(await ownerLeash.revokeAgent(), walletAddress);
    expect((await ownerLeash.state()).session).toMatchObject({ expiresAt: 0, version: 2 });
    await expect(agentPay(merchant.address, 1n), "revoked session").rejects.toThrow();

    // 7. Owner spends past the agent limits (library period cap still applies).
    await submit(await ownerLeash.pay(merchant.address, 50n * ADA, owner.keyHash), walletAddress);
    await expect(
      ownerLeash.pay(merchant.address, 30n * ADA, owner.keyHash),
      "owner over the global period cap",
    ).rejects.toThrow();

    // 8. Owner closes the wallet: NFT burned, funds released.
    await submit(await ownerLeash.close());
    expect(await ownerLeash.findWalletUtxo()).toBeUndefined();
    const merchantLovelace = (await provider.fetchAddressUTxOs(merchant.address)).reduce(
      (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")!.quantity),
      0n,
    );
    expect(merchantLovelace).toBe((5n + 10n + 10n + 1n + 50n) * ADA);
  }, 900_000);
});
