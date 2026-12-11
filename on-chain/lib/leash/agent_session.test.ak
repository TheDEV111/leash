use aiken/collection/list
use aiken/fuzz
use aiken/interval.{Interval}
use cardano/address.{Script, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use leash/agent_session.{
  SessionState, registration_state_valid, validate_withdraw,
}

// ------------------------------------------------------------------ fixtures

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/// The wallet's spending script hash; also the policy of its NFT.
const wallet_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wallet_token = "wallet"

const owner = #"0101010101010101010101010101010101010101010101010101010101"

const agent = #"0202020202020202020202020202020202020202020202020202020202"

const stranger = #"0303030303030303030303030303030303030303030303030303030303"

const token_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const ada = 1_000_000

/// Session expiry used by most tests (POSIX ms).
const expiry = 1_000_000

fn session(spent: Int) -> SessionState {
  SessionState {
    agent,
    expires_at: expiry,
    per_tx_cap: 10 * ada,
    budget: 20 * ada,
    spent,
    version: 0,
  }
}

fn wallet_output(value: Assets, state: SessionState) -> Output {
  let data: Data = state
  Output {
    address: from_script(wallet_hash),
    value: assets.merge(value, assets.from_asset(wallet_hash, wallet_token, 1)),
    datum: InlineDatum(
      WalletDatum { spenders: [Pair(own_hash, data)], depositors: [] },
    ),
    reference_script: None,
  }
}

fn spend_tx(
  input: Assets,
  output: Assets,
  current: SessionState,
  next: SessionState,
  signers: List<ByteArray>,
  validity: Interval,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: OutputReference {
          transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
          output_index: 0,
        },
        output: wallet_output(input, current),
      },
    ],
    outputs: [wallet_output(output, next)],
    extra_signatories: signers,
    validity_range: validity,
  }
}

fn validate(tx: Transaction) -> Bool {
  validate_withdraw(tx, Script(wallet_hash), wallet_token, own_hash, owner)
}

/// Agent spends `amount` lovelace out of a 100 ADA wallet, valid until `until`.
fn agent_spend(
  amount: Int,
  current: SessionState,
  next: SessionState,
  until: Int,
) -> Bool {
  validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(100 * ada - amount),
      current,
      next,
      [agent],
      interval.between(0, until),
    ),
  )
}

// ---------------------------------------------------------------- agent path

test agent_spend_within_limits() {
  agent_spend(5 * ada, session(0), session(5 * ada), expiry)
}

test agent_spend_exactly_per_tx_cap() {
  agent_spend(10 * ada, session(0), session(10 * ada), expiry)
}

test agent_spend_reaching_budget_exactly() {
  agent_spend(5 * ada, session(15 * ada), session(20 * ada), expiry)
}

test agent_rejected_over_per_tx_cap() {
  !agent_spend(10 * ada + 1, session(0), session(10 * ada + 1), expiry)
}

test agent_rejected_over_cumulative_budget() {
  !agent_spend(6 * ada, session(15 * ada), session(21 * ada), expiry)
}

test agent_rejected_after_expiry() {
  !agent_spend(1 * ada, session(0), session(1 * ada), expiry + 1)
}

test agent_rejected_when_revoked() {
  let revoked = SessionState { ..session(0), expires_at: 0 }
  !agent_spend(1 * ada, revoked, SessionState { ..revoked, spent: 1 * ada }, 0)
}

test agent_rejected_without_signature() {
  !validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(99 * ada),
      session(0),
      session(1 * ada),
      [stranger],
      interval.between(0, expiry),
    ),
  )
}

test agent_rejected_with_unbounded_validity() {
  !validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(99 * ada),
      session(0),
      session(1 * ada),
      [agent],
      interval.after(0),
    ),
  )
}

test agent_rejected_when_understating_spent() {
  !agent_spend(5 * ada, session(0), session(4 * ada), expiry)
}

test agent_rejected_when_not_recording_spend() {
  !agent_spend(5 * ada, session(0), session(0), expiry)
}

test agent_rejected_when_raising_own_budget() {
  !agent_spend(
    5 * ada,
    session(0),
    SessionState { ..session(5 * ada), budget: 1_000 * ada },
    expiry,
  )
}

test agent_rejected_when_extending_expiry() {
  !agent_spend(
    5 * ada,
    session(0),
    SessionState { ..session(5 * ada), expires_at: expiry * 10 },
    expiry,
  )
}

test agent_rejected_when_changing_version() {
  !agent_spend(
    5 * ada,
    session(0),
    SessionState { ..session(5 * ada), version: 1 },
    expiry,
  )
}

test agent_rejected_when_rotating_agent_key() {
  !agent_spend(
    5 * ada,
    session(0),
    SessionState { ..session(5 * ada), agent: stranger },
    expiry,
  )
}

test agent_rejected_moving_native_assets() {
  let tokens = assets.from_asset(token_policy, "gold", 100)
  !validate(
    spend_tx(
      assets.merge(assets.from_lovelace(100 * ada), tokens),
      assets.from_lovelace(100 * ada),
      session(0),
      session(0),
      [agent],
      interval.between(0, expiry),
    ),
  )
}

test agent_may_keep_native_assets_while_spending_lovelace() {
  let tokens = assets.from_asset(token_policy, "gold", 100)
  validate(
    spend_tx(
      assets.merge(assets.from_lovelace(100 * ada), tokens),
      assets.merge(assets.from_lovelace(95 * ada), tokens),
      session(0),
      session(5 * ada),
      [agent],
      interval.between(0, expiry),
    ),
  )
}

test agent_rejected_with_negative_outflow() {
  !validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(101 * ada),
      session(0),
      session(-1 * ada),
      [agent],
      interval.between(0, expiry),
    ),
  )
}

// ---------------------------------------------------------------- owner path

test owner_bypasses_session_limits() {
  validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(10 * ada),
      session(0),
      session(0),
      [owner],
      interval.everything,
    ),
  )
}

test owner_spend_must_not_touch_session_state() {
  !validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(90 * ada),
      session(15 * ada),
      session(0),
      [owner],
      interval.everything,
    ),
  )
}

test owner_and_agent_cosigned_uses_owner_path() {
  validate(
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(50 * ada),
      session(0),
      session(0),
      [agent, owner],
      interval.everything,
    ),
  )
}

// ----------------------------------------------------- registration (publish)

test registration_accepts_fresh_session() {
  registration_state_valid(session(0), 0)
}

test registration_accepts_renewal_mid_session() {
  registration_state_valid(
    SessionState { ..session(15 * ada), budget: 40 * ada, expires_at: expiry * 2 },
    0,
  )
}

test registration_accepts_revoked_session() {
  registration_state_valid(
    SessionState { ..session(15 * ada), expires_at: 0, budget: 15 * ada },
    0,
  )
}

test registration_rejects_wrong_version() {
  !registration_state_valid(session(0), 1)
}

test registration_rejects_spent_over_budget() {
  !registration_state_valid(session(25 * ada), 0)
}

test registration_rejects_negative_spent() {
  !registration_state_valid(session(-1), 0)
}

test registration_rejects_negative_cap() {
  !registration_state_valid(SessionState { ..session(0), per_tx_cap: -1 }, 0)
}

test registration_rejects_negative_expiry() {
  !registration_state_valid(SessionState { ..session(0), expires_at: -1 }, 0)
}

test registration_rejects_malformed_data() fail {
  let junk: Data = 42
  registration_state_valid(junk, 0)
}

// ---------------------------------------------------------------- properties

/// Any spend up to the per-tx cap, from a fresh session, is accepted and
/// recorded exactly.
test prop_spend_within_cap_accepted(amount via fuzz.int_between(0, 10_000_000)) {
  agent_spend(amount, session(0), session(amount), expiry)
}

/// Any spend above the per-tx cap is rejected, whatever the agent records.
test prop_spend_over_cap_rejected(
  amount via fuzz.int_between(10_000_001, 100_000_000),
) {
  !agent_spend(amount, session(0), session(amount), expiry)
}

/// From any prior spend, the session never ends up over budget.
test prop_budget_never_exceeded(
  pair via fuzz.both(
    fuzz.int_between(0, 20_000_000),
    fuzz.int_between(0, 10_000_000),
  ),
) {
  let (spent, amount) = pair
  let accepted =
    agent_spend(amount, session(spent), session(spent + amount), expiry)
  accepted == ( spent + amount <= 20 * ada )
}

// ------------------------------------------------- agent fee change / self-pay

fn agent_address() -> address.Address {
  address.from_verification_key(agent)
}

fn merchant_address() -> address.Address {
  address.from_verification_key(stranger)
}

/// A realistic agent spend: the wallet pays `amount` to a merchant (or to the
/// agent when `to_agent`), and the agent funds the fee from its own 10 ADA
/// UTxO, receiving `change_back` lovelace back.
fn spend_with_fee_input(
  amount: Int,
  change_back: Int,
  to_agent: Bool,
) -> Transaction {
  let base =
    spend_tx(
      assets.from_lovelace(100 * ada),
      assets.from_lovelace(100 * ada - amount),
      session(0),
      session(amount),
      [agent],
      interval.between(0, expiry),
    )
  let fee_input =
    Input {
      output_reference: OutputReference {
        transaction_id: #"1111111111111111111111111111111111111111111111111111111111111111",
        output_index: 0,
      },
      output: Output {
        address: agent_address(),
        value: assets.from_lovelace(10 * ada),
        datum: NoDatum,
        reference_script: None,
      },
    }
  let payout =
    Output {
      address: if to_agent {
        agent_address()
      } else {
        merchant_address()
      },
      value: assets.from_lovelace(amount),
      datum: NoDatum,
      reference_script: None,
    }
  let change =
    Output {
      address: agent_address(),
      value: assets.from_lovelace(change_back),
      datum: NoDatum,
      reference_script: None,
    }
  Transaction {
    ..base,
    inputs: list.concat(base.inputs, [fee_input]),
    outputs: list.concat(base.outputs, [payout, change]),
  }
}

test agent_fee_change_back_to_agent_is_allowed() {
  validate(spend_with_fee_input(5 * ada, 10 * ada - 200_000, False))
}

test agent_rejected_paying_itself() {
  !validate(spend_with_fee_input(5 * ada, 10 * ada - 200_000, True))
}

test agent_rejected_inflating_own_change() {
  // No payout output: the 5 ADA leaves the wallet as extra agent change.
  !validate(spend_with_fee_input(5 * ada, 15 * ada - 200_000, False))
}
