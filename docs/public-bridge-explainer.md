# Hive Bridge Public Explainer

## What This Bridge Does

This bridge lets people move value between Hive and Ethereum:

- `HIVE/HBD -> Ethereum`: users receive wrapped tokens.
- `Ethereum -> HIVE/HBD`: users burn wrapped tokens and receive native tokens back on Hive.

No single operator can move funds alone. Multiple independent operators must approve each action, except for an emergency pause. The operators and their threshold are public: they are the active authority of the treasury account on Hive.

## Simple System View

```mermaid
flowchart LR
    U1[Hive User] -->|Send HIVE/HBD with destination memo| HIVE[Hive Chain]
    HIVE --> N1[Operator Node A]
    HIVE --> N2[Operator Node B]
    HIVE --> N3[Operator Node C]

    N1 <--> |P2P signatures| N2
    N2 <--> |P2P signatures| N3
    N1 <--> |P2P signatures| N3

    N1 -->|Enough signatures, from any node| U1
    U1 -->|Claim with the signatures| ETHC[Wrapped Token Contract]

    U2[Ethereum User] -->|Burn wrapped token| ETHC
    ETHC -->|Unwrap event| N1
    ETHC -->|Unwrap event| N2
    ETHC -->|Unwrap event| N3

    N1 -->|Threshold met: Hive transfer| HIVE
    N2 -->|Threshold met: Hive transfer| HIVE
    N3 -->|Threshold met: Hive transfer| HIVE
```

## User Journey (Non-Technical)

### A) Move from Hive to Ethereum

1. User sends HIVE/HBD to the bridge treasury with the memo `ETH:<Ethereum address>`.
   - The minimum is 10 HIVE or 10 HBD. Smaller transfers and other memos are not processed or returned automatically.
   - Send an ordinary transfer. Recurrent transfers and transfers from savings are not processed or returned automatically either.
   - The address must be your own wallet, because only that address can claim the tokens. Never use the deposit address of an exchange.
   - Claim within 30 days. The nodes stop showing the deposit an hour before the end. After that the contract refuses it, and the operators have to pay the deposit back by hand.
2. Operators detect the transfer and independently sign the same request.
3. When enough signatures are collected, the user claims with them on the Ethereum contract. The nodes never send anything to Ethereum.
4. The contract verifies signatures on-chain and then mints wrapped tokens.

### B) Move from Ethereum to Hive

1. User burns wrapped tokens in the Ethereum bridge contract, at least 1 HIVE or 1 HBD.
2. Operators detect the burn event and prepare a Hive transfer.
3. When enough signatures are collected, a signed Hive transaction is broadcast to release funds.
4. The memo of that transfer is `ETH:<transaction hash>:<log index>` of the burn, so every payout can be checked against its burn. To settle a burn by hand, operators must follow the steps in the README, otherwise it can be paid twice.

## Governance (How Rules Change)

- Operators can propose signer/threshold changes through governance memos.
- The votes are memos on Hive too. The nodes sign and share the signatures over P2P, for the treasury only after enough votes.
- Hive-side governance transactions are broadcast by the node once threshold is met.
- For Ethereum-side governance, signatures are collected and then submitted on-chain by a transaction sender.
- One operator can pause the Ethereum contracts at once. The end of a pause needs the threshold. The others can remove an operator during a pause, so nobody can keep the bridge paused alone.

## Public API

- `GET /` health, operators, thresholds, contracts and pending counts. `HEALTHY` means that users can claim and burn both tokens now
- `GET /status` only the health
- `GET /config` contracts, thresholds, treasury and the minimum
- `GET /pending-hive-wraps` deposits which can be claimed, with their signatures
- `GET /pending-hive-wraps/<Hive username or Ethereum address>` only the ones of a user
- `GET /pending-hive-unwraps` burns which are not paid yet, and why
- `GET /peers` connected peer nodes
- `GET /proposals` governance proposals of the last day, with their votes and how they ended

The pending lists have pages with `limit` (100, at most 500), `offset` and `sort` (`desc` or `asc`). `X-Total-Count` is the number of all.

To claim a deposit, call `wrap` with `amount`, `trxId`, `opInTrx` and `deadline` from its `data`, and its `signatures`. All times are in milliseconds, only `deadline` is in seconds. What a node doesn't know yet after a start is `null` or missing.
