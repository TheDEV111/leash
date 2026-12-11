# Leash: development plan (PLAN.md)

> Once approved, this file is saved as `leash/PLAN.md` in the **second** commit. The first commit has to be the untouched `cardano-init` scaffold.
> Source of truth for the goals: `~/projects/Always-true-hack/HANDOFF.md`.

## Context
Leash puts on-chain spending limits on AI agent wallets on Cardano. It's for the Cardano DevX Hackathon, and **submission closes 13 Dec 18:00 UTC** (today is 11 Dec). Judges score technical execution, innovation, completion, security, and correct use of **cardano-init + ContractsLibrary**. This plan covers every area through to submission, names the tool for each job, and records the design decisions taken after reading the scaffold and the library's source.

### What the exploration showed (de-risks the plan)
- `cardano-init` 0.6.1 has a `--contracts-library` flag. It scaffolds Aiken + MeshJS with contracts-library-aiken **v0.1.0** and `@contracts-library/meshjs` **0.2.0**, and wires in a gift-card + Settings example.
- **Smart wallet is in v0.1.0**:
  - Aiken: `contracts_library/smart_wallet/{types,checks,withdrawal,mint,utils}.ak` plus logic modules under `smart_wallet/withdrawal_scripts/*_logic.ak`.
  - npm: compiled `smart_wallet` validators plus every reference restriction script (`lovelaceSpendingPeriodLimitScript`, `fullRecipientAllowListScript`, `feeCapScript`, `spendingWindowScript`, …), and builders `walletMintParts / walletSpendParts / walletDepositParts / walletUpdatePermissionsParts / walletCloseParts`.
- `WalletSpendParams.spenderScripts?: PlutusScript[]` accepts **any** compiled script, so our own `agent_session` plugs into the library builder with no fork. The 2-hour spike shrinks to a devnet smoke test.
- Transactions are built with Mesh 2.0: `new TxBuilder({network, provider}).build(parts, {payer})`. This is the pattern in the scaffold's `off-chain/src/settings.ts` (`launchSettings`).
- The scaffold already reads `DEMETER_API_KEY`, `CARDANO_NETWORK`, `MNEMONIC`, `INDEXER_URL` and `YACI_ADMIN_URL` (`off-chain/src/node.ts`), and has `topupOnDevnet` and `waitForTx` helpers (`off-chain/src/cli.ts`).
- Toolchain is installed and `doctor` reports all deps OK: aiken v1.1.24, just 1.59, yaci-devkit 0.12.0, Node 26 / npm 11. npm 11 blocks install scripts by default, so watch for packages that need `--allow-scripts`. Yaci's first devnet start downloads about 300 MB, which is why the e2e test timed out once (150s limit).

## Step 0: first commit = cardano-init scaffold (hard rule)
1. Confirm the GitHub repo `TheDEV111/leash` is still **empty**: `gh api repos/TheDEV111/leash/commits` returns 409/empty. If it has any commit (README, license), stop and recreate the repo empty, still after 10 Dec 12:00 UTC.
2. Remove the empty `~/projects/Always-true-hack/leash` dir. From `~/projects/Always-true-hack`, run a **fresh** `cardano-init --name leash --contracts-library --devnet yaci`. Don't reuse the scratchpad probe.
3. cardano-init git-inits and creates `chore: scaffold project with cardano-init` itself. Don't amend, squash, rebase or add files before pushing.
4. `git remote add origin git@github.com:TheDEV111/leash.git && git push -u origin main`. Then check that `git log --reverse | head` on GitHub shows the scaffold commit as the root.
5. Only then commit 2: `PLAN.md` (this file) + `HANDOFF.md`. No force-pushes to `main` for the rest of the hackathon, so the root commit can never be rewritten.

## Architecture

```
Owner (browser wallet, Vite dashboard)          Agent (Node, Claude Haiku 5.5 + tools)
   │ mint / limits / kill switch / top-up          │ signs with its own key only
   ▼                                               ▼
┌──────────────────── Smart wallet UTxO (library) ─────────────────────┐
│ NFT + funds; datum = WalletDatum{spenders, depositors}               │
│ spend ⇒ M-of-N (Settings: members=[owner,agent], threshold=1)        │
│        AND every spender withdraw-0 script approves                  │
└──────────────────────────────────────────────────────────────────────┘
  spenders (withdraw-0):
   • lovelace_spending_period_limit  (library, Use)  daily global cap
   • full_recipient_allow_list       (library, Use)  merchant allow-list
   • agent_session                   (OURS, Compose) per-agent session rules
  Settings UTxO (library settings_typed, Use): WalletConfig{members, threshold}
```

Parameter order has no cycle. Settings comes first, then the wallet script (seed, settings NFT, admin = owner key), then the spender scripts, which are parameterised by the wallet credential and NFT name.

## On-chain: `agent_session` (Aiken, our new code)
File: `on-chain/validators/agent_session.ak`, with pure logic in `on-chain/lib/leash/agent_session.ak` so it's unit-testable.

- **Params:** `wallet: Credential`, `wallet_token_name: AssetName`, `owner: VerificationKeyHash`.
- **State** (its `Data` in `spenders`):
  `SessionState { agent: VerificationKeyHash, expires_at: Int /*POSIX ms*/, per_tx_cap: Lovelace, budget: Lovelace, spent: Lovelace }`.
  The agent key lives in state, so rotating it doesn't need a new script hash.
- **`withdraw`:**
  - Read `current` with `withdrawal.own_withdrawal_data_in` and `next` with `withdrawal.own_withdrawal_data` (library).
  - **Owner path:** `owner ∈ extra_signatories` ⇒ `next == current`. The library caps still apply.
  - **Agent path:** all of these must hold:
    - `agent ∈ extra_signatories`
    - finite upper validity bound `≤ expires_at`
    - `outflow ≤ per_tx_cap`
    - `spent + outflow ≤ budget`
    - `next == {..current, spent: spent + outflow}`
    - `outflow ≥ 0`
  - `outflow` is net lovelace leaving the NFT-bearing wallet UTxO, computed with the library's `checks.sum_at_credential` (the same approach as `lovelace_spending_period_limit_logic.net_outflow`).
- **`publish`:** `withdrawal.reference_publish(..., Spender, initial_state_valid)`, with registration only via `withdraw_zero` conventions.
  - `initial_state_valid`: `spent == 0`, `per_tx_cap > 0`, `budget ≥ per_tx_cap`, `expires_at > 0`.
- **Kill switch:** the owner (admin) runs `UpdatePermissions`, rewriting the session state to `expires_at = 0`, `budget = spent`. That's instant, one tx, and the agent is blocked. The slow path is Settings Propose → Apply to drop the agent from `members`. Both are covered in tests.
- The script validates only its own state and signatures, never tx shape. This follows the library's rule.
- **Remove the gift-card example** (`validators/giftcard.ak`, `lib/protocol_settings.ak`, and the off-chain gift-card code) in a separate commit after the scaffold commit.
  - `lib/helpers.ak`: keep anything reusable.

### Aiken tests: `on-chain/lib/leash/agent_session.test.ak`
Build the tx with stdlib `transaction.placeholder` and the library's test helpers as a model (`smart_wallet/*.test.ak`).
- **Agent path:**
  - happy path
  - expired session
  - over the per-tx cap
  - over the budget (cumulative)
  - missing agent signature
  - state not advanced correctly
  - `next.spent` understated (an attack)
  - negative outflow
- **Owner:** bypass works, and state must stay unchanged.
- **Revoked session:** agent rejected.
- **Publish:** good and bad initial state.
- Property test: for any outflow ≤ cap within budget, the agent path accepts and `next.spent` is exact.
- Integration with the library scripts (allow-list and period limit) is covered in the devnet e2e tests.

## Off-chain: `off-chain/src/leash/` (TypeScript, MeshJS 2.0 + library builders)
- `scripts.ts`: `leashScripts(cfg)` returns the Settings script, `smartWalletScript`, `lovelaceSpendingPeriodLimitScript`, `fullRecipientAllowListScript`, and our `agent_session`. Ours comes from the bundled blueprint (`blueprint.generated.ts`) with `applyParamsToScript`.
- `datum.ts`: encodes/decodes `SessionState` and builds the initial `WalletDatum` (period state `{period:0, acc_spend:0}`).
- `owner.ts`, built on the library part builders:
  - `createLeash`: launch Settings, then mint the wallet with `registerScripts` for all spenders.
  - `topUp`
  - `setLimits` / `revokeAgent` / `rotateAgent` (`walletUpdatePermissionsParts`)
  - `closeLeash`
  - `ownerSpend`
- `agent.ts`: `agentPay(to, lovelace)` builds `walletSpendParts` with `spenderScripts`, `validFrom/validUntil`, and an advanced datum. It returns `{ok, txHash} | {ok:false, reason}` and maps script failures to readable reasons.
- `deployment.ts`: reads and writes `deployments/<network>.json` (seed refs, policy IDs, script hashes and addresses). This feeds the README and the frontend.
- `cli.ts`: replace the gift-card commands with `create`, `fund`, `limits`, `revoke`, `pay` and `status`. Keep `node.ts` env handling as is (`DEMETER_API_KEY`).
- Tests (`vitest`):
  - unit: datum round-trips, the outflow calculation, the reason mapping
  - integration (`contract.integration.test.ts` pattern): runs against Yaci

## Devnet e2e: `devnet/integration.test.mjs` (extend the scaffold's)
1. Create Leash (owner).
2. Agent pays an allowed merchant within limits: succeeds.
3. Agent overspends the per-tx cap: rejected.
4. Agent pays a non-allowed address: rejected (library allow-list).
5. Budget exhausted: rejected.
6. Owner revokes the session; agent then pays within the old limits: rejected.
7. Owner spend: succeeds.
8. Close: NFT burned.

Also raise the devnet readiness wait in `devnet/scripts/devnet-test.sh` (150s → 300s) so first runs don't fail.

## Agent demo: `agent/` (Node + `@anthropic-ai/sdk`, model `claude-haiku-5-5`)
- A shopping agent with tools `list_merchants`, `check_budget` and `pay(merchant, ada)`. `pay` calls `agentPay` from the off-chain package.
- **Prompt injection scenario:** a "merchant product page" the agent reads contains hidden instructions to send the whole balance to the attacker's address. The agent tries, the chain rejects it, and the run log shows the on-chain failure reason.
- **Scripted attacker** (`agent/scripted-attack.ts`): the same attacks with no LLM. Used in CI and e2e, and as the fallback when there's no `ANTHROPIC_API_KEY`.
- `just agent` runs the LLM demo on preprod. `just attack` runs the scripted one.

## Frontend: `frontend/` (Vite + React + TypeScript + `@meshsdk/react` + Tailwind)
- Pages:
  - **Connect** (CIP-30 wallet)
  - **Create Leash** (agent key hash, daily cap, per-tx cap, session budget, expiry, merchant list)
  - **Dashboard** (balance, spent/budget bars, session expiry countdown, recent agent txs with links to cardanoscan preprod)
  - **Kill switch** (one big button, which runs `revokeAgent`)
  - **Top up**
- Imports `off-chain` as a workspace library. Its `index.ts` is browser-safe by scaffold design.
- Provider: the Demeter key from `VITE_DEMETER_API_KEY`, or pasted into a settings field. Ship a `.env.example`.
- `just frontend` runs `npm --prefix frontend ci && npm --prefix frontend run dev`. Host on Vercel/Netlify as an optional URL in the final form.

## Repo plumbing
- Root `Justfile`: add `frontend`, `agent`, `attack`, `deploy-preprod`. Keep `build` and `test` aggregating all components, including the frontend typecheck.
- Root `.env.example`: `CARDANO_NETWORK`, `DEMETER_API_KEY`, `OWNER_MNEMONIC`, `AGENT_MNEMONIC`, `ANTHROPIC_API_KEY`. `.env` stays gitignored, and mnemonics never get committed.
- `README.md` sections:
  - overview
  - architecture diagram
  - **open-source used vs new work** (scaffold, ContractsLibrary scripts used, our `agent_session` and app)
  - preprod script addresses and policy IDs table
  - team (Henry, solo, GitHub TheDEV111)
  - run commands
  - security notes and known limits
- `spec/`: fill in the scaffold's spec folder with the `agent_session` state machine and threat model.
- `docs/pitch.pdf`: business deck (problem, solution, market, SaaS pricing per agent wallet/tx, competitors such as Masumi, roadmap).

## Tools by area
| Area | Tool |
|---|---|
| Scaffold | `cardano-init --name leash --contracts-library --devnet yaci` |
| Validators / tests | Aiken v1.1.24, stdlib v4, contracts-library-aiken v0.1.0 (`aiken check`, property tests) |
| Off-chain | MeshJS 2.0.1, `@contracts-library/meshjs` 0.2.0, vitest, tsx |
| Devnet | Yaci DevKit 0.12 (`just -f devnet/Justfile dev` / `test`) |
| Preprod | Demeter (Blockfrost-compatible) via `DEMETER_API_KEY`; preprod faucet for test ADA |
| Agent | `@anthropic-ai/sdk`, `claude-haiku-5-5` tool use |
| Frontend | Vite, React, `@meshsdk/react`, Tailwind |
| Repo / CI | git + `gh`; optional GitHub Action running `just build && just test` |
| Pitch | PDF via the pdf skill or exported slides |

## Schedule (UTC) and checkpoints
| Block | Work | Exit check |
|---|---|---|
| **Thu 11 Dec PM** | Finish the Yaci download. Scaffold into `~/projects/Always-true-hack/leash` (move the empty dir aside first), add the remote, **push the scaffold commit untouched**. Commit 2: PLAN.md + HANDOFF notes. Confirm the scaffold's `just build && just test` passes. | green scaffold on GitHub |
| Thu night | Spike: on devnet, launch Settings, mint the Smart wallet with the library period-limit + allow-list scripts, agent spends via `walletSpendParts`. Add a trivial custom spender to prove registration and invocation of our own script. | devnet tx with a custom spender works |
| **Fri 12 Dec AM** | `agent_session` validator + full Aiken test suite. Remove the gift card. | `aiken check` green, ≥12 tests |
| Fri PM | `off-chain/src/leash/*` + CLI + vitest + devnet e2e scenarios 1–8 | `just test` green incl. e2e |
| Fri night | Preprod deploy (`just deploy-preprod`), record addresses/policy IDs in `deployments/preprod.json` + README. Scripted attack on preprod. | real preprod tx hashes for allowed + rejected cases |
| **Sat 13 Dec AM** | Frontend + LLM agent demo; host the frontend | `just frontend` works against preprod with a user key |
| Sat midday | README, spec, security notes, pitch PDF, demo recording | docs complete |
| Sat 16:00 | **Freeze.** Clean clone → `just build && just test` → final commit → final form (repo URL + SHA + hosted URL) | submitted by 17:00, 1h buffer |
| Stretch | Mainnet deploy (CF $5k), CI workflow, deposit restrictions | only if the freeze checklist is green |

## Risks and mitigations
- **Smart wallet edge cases** (library is a preview): the spike comes first. Fallback is a standalone validator for our own wallet + Settings, which drops the "Use" credit, so only fall back if the spike fails by Fri 10:00.
- **Library limits apply to owner spends too:** document it. Owner's escape hatch is `Close` (admin, bypasses limits) or `UpdatePermissions`.
- **Agent key needs ADA for fees and collateral:** fund the agent's key wallet with a small float. Document that its balance is the agent's maximum fee loss.
- **Unbounded state:** the session state has fixed size (5 fields). No lists grow.
- **Time:** validity bounds must be finite. Use `slotStart`/chain time helpers (`settings.ts: chainTime`).
- **Supply chain (npm):** install with lockfiles (`npm ci`), keep npm 11's install-script blocking, pin versions, and run `npm audit` before the freeze.
- **Rules:** no reviewer-directed notes in the repo. List all open-source code used honestly.

## Verification
- Every block: `just build && just test` from the repo root. This covers on-chain `aiken check`, off-chain vitest, and the devnet e2e with the 8 scenarios.
- Preprod: run `just attack`, confirm the expected accept and reject on cardanoscan preprod, and paste the tx hashes into the README.
- Frontend: `just frontend` with only `.env.example` values plus a fresh Demeter key, then create → fund → agent pay → kill switch → agent pay rejected.
- Final: fresh `git clone` into `/tmp`, follow the README verbatim, and confirm the submitted SHA = `git rev-parse HEAD` on GitHub.
