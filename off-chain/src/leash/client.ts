import {
  type Asset,
  type BuiltTx,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  launchParts,
  type WalletDatum,
  walletCloseParts,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  walletUpdatePermissionsParts,
} from "@contracts-library/meshjs";

import {
  decodePeriodState,
  decodeSessionState,
  decodeWalletDatum,
  nextPeriodState,
  type SessionState,
  sessionProblem,
  sessionStateToData,
  spendingPeriodStateToData,
  withSpenderData,
} from "./datum.js";
import {
  type LeashDeployment,
  type LeashScripts,
  leashScripts,
  type OutRef,
  spenderScripts,
  walletConfigProblem,
} from "./scripts.js";

// Transaction builders for a Leash wallet, as contracts-library MeshJS parts
// fed to Mesh's TxBuilder. Every method returns a built, UNSIGNED transaction
// (`await built.sign()` then `await built.submit()`); the `wallet` given to the
// client pays fees and signs. Browser-safe: no Node-only imports.

export type LeashProvider = IFetcher & ISubmitter;

export type LeashClientInput = {
  provider: LeashProvider;
  network: NetworkInput;
  /** The wallet that pays and signs: the owner's for owner actions, the agent's for `agentPay`. */
  wallet: TxWallet;
  deployment: LeashDeployment;
};

/** Live view of a Leash wallet. */
export type LeashState = {
  utxo: UTxO;
  datum: WalletDatum;
  lovelace: bigint;
  session: SessionState;
  period: { period: number; accSpend: number };
};

/** How long an agent payment stays valid (ms). Must outlast block production. */
export const AGENT_TX_TTL_MS = 10 * 60_000;

/** The chain's "now": latest block time (POSIX ms). */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

/** `assets` minus `lovelace` of ADA; other assets untouched. */
function minusLovelace(assets: Asset[], lovelace: bigint): Asset[] {
  return assets.map((a) =>
    a.unit === "lovelace" ? { unit: a.unit, quantity: (BigInt(a.quantity) - lovelace).toString() } : a,
  );
}

export class LeashClient {
  readonly scripts: LeashScripts;
  readonly deployment: LeashDeployment;
  private readonly input: LeashClientInput;
  private readonly builder: TxBuilder;

  constructor(input: LeashClientInput) {
    this.input = input;
    this.deployment = input.deployment;
    this.scripts = leashScripts(input.deployment);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  // ------------------------------------------------------------------ reads

  async findSettingsUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.scripts.settingsAddress,
      this.scripts.settingsPolicy + "73657474696e6773",
    );
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  async findWalletUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.scripts.walletAddress,
      this.scripts.walletUnit,
    );
    return utxos.find((u) => u.output.plutusData !== undefined);
  }

  /** Current wallet balance, session and period state. */
  async state(): Promise<LeashState> {
    const utxo = await this.findWalletUtxo();
    if (!utxo?.output.plutusData) throw new Error("Leash wallet not found on chain");
    const cbor = utxo.output.plutusData;
    return {
      utxo,
      datum: decodeWalletDatum(cbor),
      lovelace: lovelaceOf(utxo),
      session: decodeSessionState(cbor, this.scripts.sessionHash),
      period: decodePeriodState(cbor, this.scripts.periodHash),
    };
  }

  // ---------------------------------------------------------- owner: create

  /**
   * Step 1 of 2: launch the Settings UTxO holding the wallet's M-of-N config
   * (members = owner + agent, threshold 1). Spends `deployment.settingsSeed`.
   */
  async launchSettings(): Promise<BuiltTx> {
    const members = [this.deployment.ownerKeyHash, this.deployment.agentKeyHash];
    const problem = walletConfigProblem(members, 1);
    if (problem) throw new Error(`Invalid wallet config: ${problem}`);
    const seed = await this.payerUtxo(this.deployment.settingsSeed);
    return this.build(
      launchParts({
        script: this.scripts.settings,
        seedUtxo: seed,
        datum: {
          current: walletConfigToData({ members, threshold: 1 }),
          next: null,
          nextApply: null,
        },
        applyAuth: { kind: "key", hash: this.deployment.ownerKeyHash },
        networkId: this.deployment.networkId,
      }),
    );
  }

  /**
   * Step 2 of 2: mint the Smart wallet NFT with the three spenders registered
   * and the initial agent session. Spends `deployment.walletSeed`.
   */
  async mintWallet(session: SessionState): Promise<BuiltTx> {
    const problem = sessionProblem(session);
    if (problem) throw new Error(`Invalid session: ${problem}`);
    if (session.agent !== this.deployment.agentKeyHash) {
      throw new Error("Initial session agent must match the deployment's agent key");
    }
    const seed = await this.payerUtxo(this.deployment.walletSeed);
    const s = this.scripts;
    return this.build(
      walletMintParts({
        script: s.wallet,
        walletTokenName: s.walletTokenName,
        seedUtxo: seed,
        datum: {
          spenders: [
            { scriptHash: s.periodHash, data: spendingPeriodStateToData({ period: 0, accSpend: 0 }) },
            { scriptHash: s.allowListHash, data: 0 },
            { scriptHash: s.sessionHash, data: sessionStateToData(session) },
          ],
          depositors: [],
        },
        admin: { kind: "key", hash: this.deployment.ownerKeyHash },
        registerScripts: spenderScripts(s),
        networkId: this.deployment.networkId,
      }),
    );
  }

  // --------------------------------------------------------- owner: manage

  /** Add lovelace to the wallet (open Deposit: no depositor scripts). */
  async deposit(lovelace: bigint): Promise<BuiltTx> {
    const { utxo, datum } = await this.state();
    return this.build(
      walletDepositParts({
        script: this.scripts.wallet,
        walletUtxo: utxo,
        datum,
        deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
      }),
    );
  }

  /** Replace the agent session (new limits, renewal, or agent rotation). Owner only. */
  async setSession(next: SessionState): Promise<BuiltTx> {
    const { utxo, datum } = await this.state();
    return this.build(
      walletUpdatePermissionsParts({
        script: this.scripts.wallet,
        walletUtxo: utxo,
        newDatum: withSpenderData(datum, this.scripts.sessionHash, sessionStateToData(next)),
        admin: { kind: "key", hash: this.deployment.ownerKeyHash },
      }),
    );
  }

  /** Kill switch: revoke the agent session immediately. Owner only. */
  async revokeAgent(): Promise<BuiltTx> {
    const { session } = await this.state();
    return this.setSession({ ...session, expiresAt: 0, budget: session.spent });
  }

  /** Close the wallet: burn the NFT, deregister spenders; funds go to the owner. */
  async close(): Promise<BuiltTx> {
    const { utxo } = await this.state();
    return this.build(
      walletCloseParts({
        script: this.scripts.wallet,
        walletTokenName: this.scripts.walletTokenName,
        walletUtxo: utxo,
        admin: { kind: "key", hash: this.deployment.ownerKeyHash },
        deregisterScripts: spenderScripts(this.scripts),
      }),
    );
  }

  // ------------------------------------------------------------- spending

  /**
   * Pay `lovelace` from the wallet to `to`, signed by `signer` (the agent's
   * or the owner's key hash; the client's wallet must hold that key). The
   * continuation datum carries every stateful spender's next state; the
   * validators decide whether the payment is allowed.
   */
  async pay(to: string, lovelace: bigint, signer: string, now?: number): Promise<BuiltTx> {
    const state = await this.state();
    const s = this.scripts;
    const d = this.deployment;
    const validFrom = now ?? (await chainTime(this.input.provider));
    const periodEnd = (Math.floor(validFrom / d.periodMs) + 1) * d.periodMs;
    const isOwner = signer === d.ownerKeyHash;
    let validUntil = Math.min(validFrom + AGENT_TX_TTL_MS, periodEnd - 1_000);
    if (!isOwner && state.session.expiresAt > 0) {
      validUntil = Math.min(validUntil, state.session.expiresAt);
    }

    // Library period limit: always advances (owner spends count too). If the
    // cap is exceeded we still record the would-be state and let the script
    // reject it, so the refusal comes from the chain's rules.
    const nextPeriod = nextPeriodState(
      state.period,
      lovelace,
      validFrom,
      d.periodMs,
      BigInt(d.periodCap),
    ) ?? {
      period: periodEnd,
      accSpend: Number(
        (state.period.period === periodEnd ? BigInt(state.period.accSpend) : 0n) + lovelace,
      ),
    };
    let datum = withSpenderData(state.datum, s.periodHash, spendingPeriodStateToData(nextPeriod));
    if (!isOwner) {
      datum = withSpenderData(
        datum,
        s.sessionHash,
        sessionStateToData({ ...state.session, spent: state.session.spent + lovelace }),
      );
    }

    return this.build(
      walletSpendParts({
        script: s.wallet,
        walletUtxo: state.utxo,
        settingsUtxo: await this.requireSettingsUtxo(),
        datum,
        payoutAddress: to,
        payoutAmount: [{ unit: "lovelace", quantity: lovelace.toString() }],
        changeAmount: minusLovelace(state.utxo.output.amount, lovelace),
        signers: [signer],
        spenderScripts: spenderScripts(s),
        validFrom,
        validUntil,
      }),
    );
  }

  // -------------------------------------------------------------- helpers

  private async requireSettingsUtxo(): Promise<UTxO> {
    const utxo = await this.findSettingsUtxo();
    if (!utxo) throw new Error("Settings UTxO not found: launch it first");
    return utxo;
  }

  /** The payer's UTxO at `ref` (a seed must be spent by the payer). */
  private async payerUtxo(ref: OutRef): Promise<UTxO> {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    const seed = utxos.find((u) => u.txHash === ref.txHash && u.outputIndex === ref.outputIndex);
    if (!seed) throw new Error(`Seed UTxO ${ref.txHash}#${ref.outputIndex} not in the payer's wallet`);
    return toMeshUtxo(seed);
  }

  private build(parts: Parameters<TxBuilder["build"]>[0]): Promise<BuiltTx> {
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
