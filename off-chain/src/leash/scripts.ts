import { applyParamsToScript, type PlutusScript, resolveScriptHash } from "@meshsdk/core";
import {
  type Credential,
  credentialToData,
  fullRecipientAllowListScript,
  lovelaceSpendingPeriodLimitScript,
  nftNameFromRef,
  SETTINGS_TOKEN_NAME,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  withdrawalScriptAddress,
} from "@contracts-library/meshjs";

import { bundledBlueprint, findValidator } from "../contract.js";

// Everything a Leash wallet is made of, derived deterministically from a small
// deployment record. Nothing here touches the chain.
//
//   Settings (library `settings`)          WalletConfig { members: [owner, agent], threshold: 1 }
//   Smart wallet (library `smart_wallet`)  NFT-bearing UTxO, admin = owner key
//   spenders (withdraw-0):
//     lovelace_spending_period_limit (library)   global cap per period
//     full_recipient_allow_list      (library)   merchants + owner + agent fee-change address
//     agent_session                  (ours)      per-agent session rules
//
// The Smart wallet's WalletConfig has two fields, so it is stored with the
// library's untyped `settings` script (the typed variant only accepts
// single-field values). Only the owner key may propose or apply changes to it;
// `walletConfigProblem` validates a config before it is written.

/** A UTxO reference used as a one-shot seed. */
export type OutRef = { txHash: string; outputIndex: number };

/** The persistent record that fully determines a Leash wallet's scripts. */
export type LeashDeployment = {
  /** 0 for test networks (devnet/preview/preprod), 1 for mainnet. */
  networkId: 0 | 1;
  /** Owner payment key hash: Smart wallet admin, Settings authority, session bypass. */
  ownerKeyHash: string;
  /** Agent payment key hash (initial session agent and Settings member). */
  agentKeyHash: string;
  /** The agent's fee-paying address; its change output must pass the allow-list. */
  agentAddress: string;
  /**
   * The owner's address: allowed so the owner's fee change passes the
   * allow-list and the owner can withdraw to itself. Paying the owner is not
   * a leak, so the agent may pay it too.
   */
  ownerAddress: string;
  /** Seed spent when launching the Settings UTxO. */
  settingsSeed: OutRef;
  /** Minimum ms between a Settings proposal and its application. */
  settingsApplyDelay: number;
  /** Seed spent when minting the Smart wallet NFT. */
  walletSeed: OutRef;
  /** Global cap: period length in ms (e.g. 86_400_000 for daily). */
  periodMs: number;
  /** Global cap: max lovelace leaving the wallet per period, owner included. */
  periodCap: number;
  /** Merchant addresses (bech32) the wallet may pay. */
  merchants: string[];
};

export type LeashScripts = {
  settings: PlutusScript;
  settingsPolicy: string;
  settingsAddress: string;
  wallet: PlutusScript;
  /** Smart wallet script hash = NFT policy id. */
  walletHash: string;
  walletAddress: string;
  walletTokenName: string;
  /** Asset unit of the wallet NFT (policy + name). */
  walletUnit: string;
  walletCredential: Credential;
  period: PlutusScript;
  periodHash: string;
  allowList: PlutusScript;
  allowListHash: string;
  /** Session script at version 0 (the one minted with the wallet). */
  session: PlutusScript;
  sessionHash: string;
  /** The session script for any version (each session change bumps it). */
  sessionAt: (version: number) => PlutusScript;
  /** Reward addresses of the three withdraw-0 spenders, for display. */
  rewardAddresses: { period: string; allowList: string; session: string };
};

const PLUTUS_V3 = "V3" as const;

function hashOf(script: PlutusScript): string {
  return resolveScriptHash(script.code, script.version);
}

/** The library Settings parameters for a Leash deployment (owner-controlled). */
export function leashSettingsParams(d: LeashDeployment): SettingsParams {
  const owner = { kind: "key", hash: d.ownerKeyHash } as const;
  return {
    seedUtxo: d.settingsSeed,
    proposeAuth: owner,
    applyAuth: owner,
    applyDelay: d.settingsApplyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/** Our `agent_session` validator, parameterised for one wallet and session version. */
export function agentSessionScript(
  walletCredential: Credential,
  walletTokenName: string,
  ownerKeyHash: string,
  version: number,
): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: run `just build` at the repo root first.");
  }
  const compiled = findValidator(bundledBlueprint, "agent_session.withdraw");
  return {
    code: applyParamsToScript(
      compiled,
      [credentialToData(walletCredential), walletTokenName, ownerKeyHash, BigInt(version)],
      "Mesh",
    ),
    version: PLUTUS_V3,
  };
}

/** Derive every script, hash and address of a Leash wallet. */
export function leashScripts(d: LeashDeployment): LeashScripts {
  const settings = settingsScript(leashSettingsParams(d));
  const settingsPolicy = hashOf(settings);
  const walletTokenName = nftNameFromRef(d.walletSeed);
  const wallet = smartWalletScript({
    seedUtxo: d.walletSeed,
    settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName,
    admin: { kind: "key", hash: d.ownerKeyHash },
  });
  const walletHash = hashOf(wallet);
  const walletCredential: Credential = { kind: "script", hash: walletHash };
  const scoped = { wallet: walletCredential, walletTokenName };

  const period = lovelaceSpendingPeriodLimitScript({
    ...scoped,
    interval: d.periodMs,
    maxSpend: d.periodCap,
  });
  const allowList = fullRecipientAllowListScript({
    ...scoped,
    allowed: [...d.merchants, d.ownerAddress, d.agentAddress],
  });
  const sessionAt = (version: number) =>
    agentSessionScript(walletCredential, walletTokenName, d.ownerKeyHash, version);
  const session = sessionAt(0);

  return {
    settings,
    settingsPolicy,
    settingsAddress: settingsScriptAddress(settings, d.networkId),
    wallet,
    walletHash,
    walletAddress: smartWalletScriptAddress(wallet, d.networkId),
    walletTokenName,
    walletUnit: walletHash + walletTokenName,
    walletCredential,
    period,
    periodHash: hashOf(period),
    allowList,
    allowListHash: hashOf(allowList),
    session,
    sessionHash: hashOf(session),
    sessionAt,
    rewardAddresses: {
      period: withdrawalScriptAddress(period, d.networkId),
      allowList: withdrawalScriptAddress(allowList, d.networkId),
      session: withdrawalScriptAddress(session, d.networkId),
    },
  };
}

/** The spender scripts, with the given session instance (default: version 0). */
export function spenderScripts(s: LeashScripts, session: PlutusScript = s.session): PlutusScript[] {
  return [s.period, s.allowList, session];
}

export { hashOf as scriptHashOf };

/** Mirrors the library's M-of-N rule so a bad config never reaches Settings. */
export function walletConfigProblem(members: string[], threshold: number): string | null {
  const unique = new Set(members.map((m) => m.toLowerCase()));
  if (members.some((m) => !/^[0-9a-f]{56}$/i.test(m))) return "members must be 28-byte key hashes";
  if (unique.size !== members.length) return "members must be distinct";
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > unique.size) {
    return "threshold must be between 1 and the number of members";
  }
  return null;
}

export { SETTINGS_TOKEN_NAME };
