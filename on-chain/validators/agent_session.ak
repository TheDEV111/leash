use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal.{Spender}
use leash/agent_session as session

/// Leash agent session: a withdraw-0 spender plugged into a contracts-library
/// Smart wallet's `spenders` map. See `lib/leash/agent_session.ak`.
///
/// Parameters: the wallet's script credential, the asset name of its NFT, the
/// owner key that bypasses session rules, and the session `version` (each
/// session change swaps in the next instance, see the library module docs).
validator agent_session(
  wallet: Credential,
  wallet_token_name: AssetName,
  owner: VerificationKeyHash,
  version: Int,
) {
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    session.validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      owner,
    )
  }

  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      Spender,
      fn(data) { session.registration_state_valid(data, version) },
    )
  }

  else(_) {
    fail
  }
}
