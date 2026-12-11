import { type Data, deserializeDatum, mConStr, mConStr0 } from "@meshsdk/core";
import {
  type DelegatedScript,
  type SpendingPeriodState,
  spendingPeriodStateToData,
  type WalletDatum,
} from "@contracts-library/meshjs";

// Plutus data encoding for Leash: our `agent_session` state, and decoding of
// the contracts-library Smart wallet datum read back from chain, so a spend can
// carry every stateful spender's next state in the continuation datum.
//
// No Node-only dependencies: safe in the browser frontend.

/** `SessionState` of on-chain/lib/leash/agent_session.ak. */
export type SessionState = {
  /** Agent payment key hash (hex). */
  agent: string;
  /** POSIX ms after which the agent may not spend; 0 = revoked. */
  expiresAt: number;
  /** Max lovelace per agent transaction. */
  perTxCap: bigint;
  /** Max cumulative lovelace for the session. */
  budget: bigint;
  /** Lovelace spent by the agent so far. */
  spent: bigint;
  /** Session script instance this state belongs to (a script parameter too). */
  version: number;
};

/** `SessionState` as Plutus data: `Constr 0 [agent, expires_at, per_tx_cap, budget, spent, version]`. */
export function sessionStateToData(s: SessionState): Data {
  return mConStr0([s.agent, BigInt(s.expiresAt), s.perTxCap, s.budget, s.spent, BigInt(s.version)]);
}

/** Mirrors on-chain `initial_state_valid`, so bad limits fail before a tx is built. */
export function sessionProblem(s: SessionState): string | null {
  if (!/^[0-9a-f]{56}$/i.test(s.agent)) return "agent must be a 28-byte key hash (hex)";
  if (s.spent !== 0n) return "a new session must start with spent = 0";
  if (s.perTxCap <= 0n) return "per-transaction cap must be positive";
  if (s.budget < s.perTxCap) return "session budget must be at least the per-transaction cap";
  if (s.expiresAt <= 0) return "session expiry must be set";
  if (s.version !== 0) return "a new wallet's session starts at version 0";
  return null;
}

/** Plutus data as `deserializeDatum` returns it (detailed JSON schema). */
export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

type PlutusConstr = { constructor: number | bigint; fields: PlutusJson[] };

/** Every JS object inherits `constructor`, so check its type, not its presence. */
function isConstr(j: PlutusJson | undefined): j is PlutusConstr {
  const c = (j as { constructor?: unknown } | undefined)?.constructor;
  return typeof c === "number" || typeof c === "bigint";
}

/** Convert detailed-schema JSON back into Mesh `Data`, losslessly. */
export function jsonToData(j: PlutusJson): Data {
  if (isConstr(j)) {
    return mConStr(Number(j.constructor), j.fields.map(jsonToData));
  }
  if ("int" in j) return BigInt(j.int);
  if ("bytes" in j) return j.bytes;
  if ("list" in j) return j.list.map(jsonToData);
  if ("map" in j) return new Map(j.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  throw new Error(`Unsupported Plutus data: ${JSON.stringify(j)}`);
}

function asInt(j: PlutusJson | undefined, what: string): bigint {
  if (j && "int" in j) return BigInt(j.int);
  throw new Error(`${what}: expected an integer`);
}

function asBytes(j: PlutusJson | undefined, what: string): string {
  if (j && "bytes" in j) return j.bytes;
  throw new Error(`${what}: expected bytes`);
}

function asConstr(j: PlutusJson | undefined, what: string): PlutusJson[] {
  if (isConstr(j) && Number(j.constructor) === 0) {
    return j.fields;
  }
  throw new Error(`${what}: expected Constr 0`);
}

function decodePairs(j: PlutusJson | undefined, what: string): DelegatedScript[] {
  if (!j || !("map" in j)) throw new Error(`${what}: expected a map`);
  return j.map.map(({ k, v }) => ({ scriptHash: asBytes(k, `${what} key`), data: jsonToData(v) }));
}

/** Decode a Smart wallet UTxO's inline datum (CBOR hex). */
export function decodeWalletDatum(datumCbor: string): WalletDatum {
  const fields = asConstr(deserializeDatum<PlutusJson>(datumCbor), "WalletDatum");
  return {
    spenders: decodePairs(fields[0], "spenders"),
    depositors: decodePairs(fields[1], "depositors"),
  };
}

/** The raw JSON form of one spender's data, for state decoding. */
function spenderJson(datumCbor: string, scriptHash: string): PlutusJson {
  const fields = asConstr(deserializeDatum<PlutusJson>(datumCbor), "WalletDatum");
  const spenders = fields[0];
  if (!spenders || !("map" in spenders)) throw new Error("spenders: expected a map");
  const entry = spenders.map.find(({ k }) => "bytes" in k && k.bytes === scriptHash);
  if (!entry) throw new Error(`spender ${scriptHash} not found in wallet datum`);
  return entry.v;
}

/** Decode our session state from a wallet datum. */
export function decodeSessionState(datumCbor: string, sessionHash: string): SessionState {
  return sessionStateFromJson(spenderJson(datumCbor, sessionHash));
}

function sessionStateFromJson(j: PlutusJson): SessionState {
  const f = asConstr(j, "SessionState");
  return {
    agent: asBytes(f[0], "agent"),
    expiresAt: Number(asInt(f[1], "expires_at")),
    perTxCap: asInt(f[2], "per_tx_cap"),
    budget: asInt(f[3], "budget"),
    spent: asInt(f[4], "spent"),
    version: Number(asInt(f[5], "version")),
  };
}

/**
 * The session spender in a wallet datum: the one entry that is neither of the
 * library spenders. Returns its hash and decoded state.
 */
export function findSessionEntry(
  datumCbor: string,
  libraryHashes: string[],
): { hash: string; state: SessionState } {
  const fields = asConstr(deserializeDatum<PlutusJson>(datumCbor), "WalletDatum");
  const spenders = fields[0];
  if (!spenders || !("map" in spenders)) throw new Error("spenders: expected a map");
  const others = spenders.map.filter(({ k }) => !("bytes" in k && libraryHashes.includes(k.bytes)));
  if (others.length !== 1) throw new Error(`expected exactly one session spender, found ${others.length}`);
  const [entry] = others;
  return { hash: asBytes(entry!.k, "session hash"), state: sessionStateFromJson(entry!.v) };
}

/** Decode the library period-limit state from a wallet datum. */
export function decodePeriodState(datumCbor: string, periodHash: string): SpendingPeriodState {
  const f = asConstr(spenderJson(datumCbor, periodHash), "SpendingPeriodState");
  return { period: Number(asInt(f[0], "period")), accSpend: Number(asInt(f[1], "acc_spend")) };
}

/**
 * Mirror of the library `lovelace_spending_period_limit` transition: the end of
 * the `[start, end)` bucket containing `validFrom`, and the new accumulated
 * spend. Returns null when the spend would break the cap.
 */
export function nextPeriodState(
  current: SpendingPeriodState,
  outflow: bigint,
  validFrom: number,
  interval: number,
  maxSpend: bigint,
): SpendingPeriodState | null {
  const period = (Math.floor(validFrom / interval) + 1) * interval;
  const acc = current.period === period ? BigInt(current.accSpend) + outflow : outflow;
  if (acc > maxSpend) return null;
  return { period, accSpend: Number(acc) };
}

/** Replace one spender's data, keeping every key and order. */
export function withSpenderData(datum: WalletDatum, scriptHash: string, data: Data): WalletDatum {
  if (!datum.spenders.some((s) => s.scriptHash === scriptHash)) {
    throw new Error(`spender ${scriptHash} not in wallet datum`);
  }
  return {
    ...datum,
    spenders: datum.spenders.map((s) => (s.scriptHash === scriptHash ? { ...s, data } : s)),
  };
}

/** Swap one spender for another in place (same position), with new data. */
export function replaceSpender(
  datum: WalletDatum,
  oldHash: string,
  newHash: string,
  data: Data,
): WalletDatum {
  if (!datum.spenders.some((s) => s.scriptHash === oldHash)) {
    throw new Error(`spender ${oldHash} not in wallet datum`);
  }
  return {
    ...datum,
    spenders: datum.spenders.map((s) => (s.scriptHash === oldHash ? { scriptHash: newHash, data } : s)),
  };
}

export { spendingPeriodStateToData };
