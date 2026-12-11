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
/// Parameters are fixed at deployment: the wallet's script credential, the
/// asset name of its NFT, and the owner key that bypasses session rules.
validator agent_session(
  wallet: Credential,
  wallet_token_name: AssetName,
  owner: VerificationKeyHash,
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
      session.initial_state_valid,
    )
  }

  else(_) {
    fail
  }
}
