import {
  type Asset,
  type BuiltTx,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type PlutusScript,
  resolveDataHash,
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
  decodeWalletDatum,
  findSessionEntry,
  nextPeriodState,
  replaceSpender,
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
  scriptHashOf,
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
  /** The live session script instance (its hash is in the datum). */
  sessionScript: PlutusScript;
  sessionHash: string;
  period: { period: number; accSpend: number };
};

/**
 * How long a payment stays valid (ms). Must outlast block production and
 * submission, and stay inside the ledger's time horizon (short on devnets).
 */
export const AGENT_TX_TTL_MS = 180_000;

/** The chain's "now": latest block time (POSIX ms). */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/** The UTxO with `dataHash` recomputed from its inline datum bytes. */
function withInlineDatumHash(utxo: UTxO): UTxO {
  const { plutusData } = utxo.output;
  if (plutusData === undefined) return utxo;
  return { ...utxo, output: { ...utxo.output, dataHash: resolveDataHash(plutusData, "CBOR") } };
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

/**
 * The library's `walletMintParts` locks a fixed 1.5 ADA in the new wallet
 * output; with three spenders in the datum that is below the ledger minimum.
 * Clear the coin on the labelled wallet output so Mesh fills in the exact
 * minimum for that output (it only does so when no coin is given).
 */
function walletOutputAutoMinCoin<T>(parts: T): T {
  if (Array.isArray(parts)) return parts.map(walletOutputAutoMinCoin) as T;
  const part = parts as { kind?: string; label?: string; output?: { amount: { coin?: string } } };
  if (part?.kind === "output" && part.label === "wallet" && part.output) {
    const { coin: _coin, ...rest } = part.output.amount;
    return { ...part, output: { ...part.output, amount: rest } } as T;
  }
  return parts;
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
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    return utxo === undefined ? undefined : withInlineDatumHash(utxo);
  }

  /**
   * The wallet UTxO. Its datum is inline, so the inline bytes are the source
   * of truth; some indexers (Yaci Store) report a `dataHash` computed over a
   * re-encoding of it, which Mesh rightly refuses. Recompute the hash from the
   * inline bytes so the UTxO describes exactly what is on chain.
   */
  async findWalletUtxo(): Promise<UTxO | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.scripts.walletAddress,
      this.scripts.walletUnit,
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    return utxo === undefined ? undefined : withInlineDatumHash(utxo);
  }

  /** Current wallet balance, session and period state. */
  async state(): Promise<LeashState> {
    const utxo = await this.findWalletUtxo();
    if (!utxo?.output.plutusData) throw new Error("Leash wallet not found on chain");
    const cbor = utxo.output.plutusData;
    const s = this.scripts;
    const entry = findSessionEntry(cbor, [s.periodHash, s.allowListHash]);
    const sessionScript = s.sessionAt(entry.state.version);
    if (scriptHashOf(sessionScript) !== entry.hash) {
      throw new Error("Session spender in the datum is not this wallet's agent_session");
    }
    return {
      utxo,
      datum: decodeWalletDatum(cbor),
      lovelace: lovelaceOf(utxo),
      session: entry.state,
      sessionScript,
      sessionHash: entry.hash,
      period: decodePeriodState(cbor, s.periodHash),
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
      walletOutputAutoMinCoin(walletMintParts({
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
      })),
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

  /**
   * Replace the agent session (new limits or renewal). Owner only.
   *
   * The library wallet keeps a kept spender's data identical across
   * `UpdatePermissions`, so the session is changed by swapping in the next
   * instance (version + 1, a new hash) in the same transaction: the old one is
   * unregistered, the new one registered (its `publish` validates the state).
   * `next.version` is set here. Rotating to a new agent also needs the
   * allow-list and Settings members updated: use a new Leash wallet for that.
   */
  async setSession(next: Omit<SessionState, "version">): Promise<BuiltTx> {
    const { utxo, datum, session, sessionScript, sessionHash } = await this.state();
    const version = session.version + 1;
    const newScript = this.scripts.sessionAt(version);
    return this.build(
      walletUpdatePermissionsParts({
        script: this.scripts.wallet,
        walletUtxo: utxo,
        newDatum: replaceSpender(
          datum,
          sessionHash,
          scriptHashOf(newScript),
          sessionStateToData({ ...next, version }),
        ),
        admin: { kind: "key", hash: this.deployment.ownerKeyHash },
        deregisterScripts: [sessionScript],
        registerScripts: [newScript],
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
    const { utxo, sessionScript } = await this.state();
    return this.build(
      walletCloseParts({
        script: this.scripts.wallet,
        walletTokenName: this.scripts.walletTokenName,
        walletUtxo: utxo,
        admin: { kind: "key", hash: this.deployment.ownerKeyHash },
        deregisterScripts: spenderScripts(this.scripts, sessionScript),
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
        state.sessionHash,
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
        spenderScripts: spenderScripts(s, state.sessionScript),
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
