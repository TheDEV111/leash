import { serializeData } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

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
import { type LeashDeployment, leashScripts, walletConfigProblem } from "./scripts.js";

const OWNER = "01".repeat(28);
const AGENT = "02".repeat(28);
const TX = "ab".repeat(32);

// Preview-format bech32 test addresses (any valid test-network address works).
const MERCHANT =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";

const DEPLOYMENT: LeashDeployment = {
  networkId: 0,
  ownerKeyHash: OWNER,
  agentKeyHash: AGENT,
  agentAddress: MERCHANT,
  ownerAddress: MERCHANT,
  settingsSeed: { txHash: TX, outputIndex: 0 },
  settingsApplyDelay: 0,
  walletSeed: { txHash: TX, outputIndex: 1 },
  periodMs: 86_400_000,
  periodCap: 50_000_000,
  merchants: [MERCHANT],
};

const SESSION: SessionState = {
  agent: AGENT,
  expiresAt: 1_800_000_000_000,
  perTxCap: 10_000_000n,
  budget: 20_000_000n,
  spent: 0n,
  version: 0,
};

describe("leash scripts", () => {
  it("derives distinct, deterministic script hashes", () => {
    const a = leashScripts(DEPLOYMENT);
    const b = leashScripts(DEPLOYMENT);
    expect(a.sessionHash).toBe(b.sessionHash);
    const hashes = [a.settingsPolicy, a.walletHash, a.periodHash, a.allowListHash, a.sessionHash];
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{56}$/);
  });

  it("binds every script to its wallet seed", () => {
    const other = leashScripts({ ...DEPLOYMENT, walletSeed: { txHash: TX, outputIndex: 2 } });
    const base = leashScripts(DEPLOYMENT);
    expect(other.walletHash).not.toBe(base.walletHash);
    expect(other.sessionHash).not.toBe(base.sessionHash);
    expect(other.settingsPolicy).toBe(base.settingsPolicy);
  });

  it("gives each session version its own script hash", () => {
    const s = leashScripts(DEPLOYMENT);
    expect(s.sessionAt(0).code).toBe(s.session.code);
    expect(s.sessionAt(1).code).not.toBe(s.session.code);
  });

  it("changes the allow-list script when merchants change", () => {
    const other = leashScripts({ ...DEPLOYMENT, merchants: [] });
    expect(other.allowListHash).not.toBe(leashScripts(DEPLOYMENT).allowListHash);
  });
});

describe("wallet config", () => {
  it("accepts owner + agent at threshold 1", () => {
    expect(walletConfigProblem([OWNER, AGENT], 1)).toBeNull();
  });
  it.each([
    [[OWNER, OWNER], 1],
    [[OWNER, AGENT], 0],
    [[OWNER, AGENT], 3],
    [["zz"], 1],
  ])("rejects %j at threshold %i", (members, threshold) => {
    expect(walletConfigProblem(members as string[], threshold as number)).not.toBeNull();
  });
});

describe("session state", () => {
  it("accepts a fresh session", () => {
    expect(sessionProblem(SESSION)).toBeNull();
  });
  it.each<[string, Partial<SessionState>]>([
    ["prior spend", { spent: 1n }],
    ["zero cap", { perTxCap: 0n }],
    ["budget below cap", { budget: 1n }],
    ["no expiry", { expiresAt: 0 }],
    ["bad agent", { agent: "00" }],
    ["non-zero version", { version: 1 }],
  ])("rejects %s", (_, patch) => {
    expect(sessionProblem({ ...SESSION, ...patch })).not.toBeNull();
  });
});

describe("wallet datum round-trip", () => {
  const scripts = leashScripts(DEPLOYMENT);
  const datum = {
    spenders: [
      { scriptHash: scripts.periodHash, data: spendingPeriodStateToData({ period: 86_400_000, accSpend: 7 }) },
      { scriptHash: scripts.allowListHash, data: 0 },
      { scriptHash: scripts.sessionHash, data: sessionStateToData({ ...SESSION, spent: 5_000_000n }) },
    ],
    depositors: [],
  };
  const cbor = serializeData(walletDatumToData(datum), "Mesh");

  it("decodes our session state", () => {
    expect(decodeSessionState(cbor, scripts.sessionHash)).toEqual({ ...SESSION, spent: 5_000_000n });
  });

  it("decodes the library period state", () => {
    expect(decodePeriodState(cbor, scripts.periodHash)).toEqual({ period: 86_400_000, accSpend: 7 });
  });

  it("re-encodes an untouched datum byte-for-byte", () => {
    expect(serializeData(walletDatumToData(decodeWalletDatum(cbor)), "Mesh")).toBe(cbor);
  });

  it("updates one spender and keeps the others", () => {
    const updated = withSpenderData(decodeWalletDatum(cbor), scripts.sessionHash, sessionStateToData(SESSION));
    const again = serializeData(walletDatumToData(updated), "Mesh");
    expect(decodeSessionState(again, scripts.sessionHash).spent).toBe(0n);
    expect(decodePeriodState(again, scripts.periodHash)).toEqual({ period: 86_400_000, accSpend: 7 });
  });
});

describe("period limit mirror", () => {
  const DAY = 86_400_000;
  it("accumulates within the same period", () => {
    expect(nextPeriodState({ period: DAY, accSpend: 10 }, 5n, 1_000, DAY, 100n)).toEqual({
      period: DAY,
      accSpend: 15,
    });
  });
  it("rolls over into a new period", () => {
    expect(nextPeriodState({ period: DAY, accSpend: 90 }, 5n, DAY + 1, DAY, 100n)).toEqual({
      period: 2 * DAY,
      accSpend: 5,
    });
  });
  it("refuses to exceed the cap", () => {
    expect(nextPeriodState({ period: DAY, accSpend: 90 }, 11n, 1_000, DAY, 100n)).toBeNull();
  });
});
