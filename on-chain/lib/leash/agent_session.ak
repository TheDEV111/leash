//// Leash `agent_session`: a stateful withdraw-0 spender script for the
//// contracts-library Smart wallet.
////
//// The wallet's M-of-N floor (members = [owner, agent], threshold = 1) lets
//// either key move funds. This script narrows what the *agent* key may do on
//// its own:
////
////   * the session must not have expired (the whole validity range must end
////     at or before `expires_at`),
////   * a single spend may move at most `per_tx_cap` lovelace out of the wallet,
////   * the session's cumulative outflow may not exceed `budget`,
////   * no native assets may leave the wallet (only lovelace is budgeted),
////   * the agent may not route wallet funds to its own key (its fee change
////     output is on the allow-list, so this closes that path),
////   * the new cumulative spend must be recorded in the continuation datum.
////
//// When the owner key signs, the session state must stay unchanged and no
//// session rule applies; the other library spenders (period limit, recipient
//// allow-list, ...) still run as a global cap on every spend.
////
//// Session versions: the library wallet only lets a kept spender's data stay
//// identical across `UpdatePermissions`, so a session is changed by swapping
//// this script for a new instance (`version + 1`, a different hash) in one
//// transaction: unregister the old, register the new. The kill switch is such
//// a swap to a revoked session (`expires_at = 0`). The wallet is never left
//// without a session script in between.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Credential, VerificationKey}
use cardano/assets.{AssetName, Lovelace}
use cardano/transaction.{Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal

/// The script's mutable state, stored as its `Data` in the wallet datum's
/// `spenders` map. Fixed size: it never grows with usage.
pub type SessionState {
  /// The agent's payment key hash. Kept in state (not a parameter) so the
  /// owner can rotate the agent without changing this script's hash.
  agent: VerificationKeyHash,
  /// POSIX ms after which the agent may no longer spend. `0` = revoked.
  expires_at: Int,
  /// Maximum lovelace the agent may move out of the wallet in one transaction.
  per_tx_cap: Lovelace,
  /// Maximum cumulative lovelace the agent may move out over the session.
  budget: Lovelace,
  /// Lovelace the agent has moved out so far in this session.
  spent: Lovelace,
  /// The script instance this state belongs to (equals the `version`
  /// parameter), so off-chain code can rebuild the script from the datum.
  version: Int,
}

/// The state checked when this script instance is registered: on wallet
/// `Mint`, and on the `UpdatePermissions` that swaps it in for an older
/// session (renewal or kill switch). Both paths already require the wallet
/// admin (owner), so the check demands a well-formed, internally consistent
/// state tagged with this instance's `version`; a revoked session
/// (`expires_at = 0`) is allowed.
pub fn registration_state_valid(data: Data, version: Int) -> Bool {
  expect state: SessionState = data
  and {
    state.version == version,
    state.spent >= 0,
    state.per_tx_cap >= 0,
    state.budget >= state.spent,
    state.expires_at >= 0,
  }
}

/// Validate one `Spend` of the wallet (the `withdraw` handler's body).
///
/// `owner` is a script parameter; the agent key and limits come from the
/// state recorded in the wallet input datum; the next state is read from the
/// wallet continuation datum.
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  owner: VerificationKeyHash,
) -> Bool {
  expect current: SessionState =
    withdrawal.own_withdrawal_data_in(self, wallet, wallet_token_name, own_hash)
  expect next: SessionState =
    withdrawal.own_withdrawal_data(self, wallet, wallet_token_name, own_hash)
  if list.has(self.extra_signatories, owner) {
    // Owner spend: session rules do not apply, but the agent's session must
    // not be altered behind the scenes by a plain spend.
    next == current
  } else {
    agent_spend_valid(self, wallet, wallet_token_name, current, next)
  }
}

/// The agent-only path. Every condition must hold.
pub fn agent_spend_valid(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  current: SessionState,
  next: SessionState,
) -> Bool {
  let (lovelace_out, other_assets_kept) =
    outflow(self, wallet, wallet_token_name)
  and {
    list.has(self.extra_signatories, current.agent),
    // `expires_at <= 0` marks a revoked session (owner kill switch). Checked
    // explicitly so revocation never depends on how far in the past the
    // agent's validity range could be set.
    current.expires_at > 0,
    valid_before(self, current.expires_at),
    other_assets_kept,
    lovelace_out >= 0,
    no_self_payment(self, current.agent),
    lovelace_out <= current.per_tx_cap,
    current.spent + lovelace_out <= current.budget,
    next == SessionState { ..current, spent: current.spent + lovelace_out },
  }
}

/// Whether the transaction's whole validity range ends no later than
/// `deadline`. An unbounded upper bound is rejected: the agent must commit to
/// a finite range so expiry can be enforced.
fn valid_before(self: Transaction, deadline: Int) -> Bool {
  when self.validity_range.upper_bound.bound_type is {
    Finite(upper) ->
      if self.validity_range.upper_bound.is_inclusive {
        upper <= deadline
      } else {
        upper - 1 <= deadline
      }
    _ -> False
  }
}

/// The agent pays its own fees, so its change output must be allowed by the
/// recipient allow-list. That must not become a way to pay itself: across the
/// whole transaction, addresses with the agent's payment key may not receive
/// more lovelace than they put in (fees make the difference negative).
fn no_self_payment(self: Transaction, agent: VerificationKeyHash) -> Bool {
  let agent_credential = VerificationKey(agent)
  let lovelace_at_agent =
    fn(outputs: List<Output>) {
      list.foldl(
        outputs,
        0,
        fn(output, total) {
          if output.address.payment_credential == agent_credential {
            total + assets.lovelace_of(output.value)
          } else {
            total
          }
        },
      )
    }
  let received = lovelace_at_agent(self.outputs)
  let contributed =
    lovelace_at_agent(list.map(self.inputs, fn(input) { input.output }))
  received <= contributed
}

/// Net lovelace leaving the NFT-bearing wallet UTxO, and whether every
/// non-lovelace asset stays in it.
fn outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> (Lovelace, Bool) {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  (
    assets.lovelace_of(input) - assets.lovelace_of(output),
    assets.without_lovelace(input) == assets.without_lovelace(output),
  )
}
