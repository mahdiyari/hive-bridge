# Hive Bridge Public Explainer

## What This Bridge Does

This bridge lets people move value between Hive and Base:

- `HIVE/HBD -> Base`: users receive wrapped tokens.
- `Base -> HIVE/HBD`: users burn wrapped tokens and receive native tokens back on Hive.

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

    N1 -->|Threshold met: mint, one node is enough| BASEC[Wrapped Token Contract]
    BASEC -->|Wrapped tokens| U2[User on Base]

    U2 -->|Burn wrapped token| BASEC
    BASEC -->|List of burns| N1
    BASEC -->|List of burns| N2
    BASEC -->|List of burns| N3

    N1 -->|Threshold met: Hive transfer| HIVE
    N2 -->|Threshold met: Hive transfer| HIVE
    N3 -->|Threshold met: Hive transfer| HIVE
```

## User Journey (Non-Technical)

### A) Move from Hive to Base

1. User sends HIVE/HBD to the bridge treasury with the memo `BASE:<address on Base>`.
   - **The address must be your own wallet on Base. Never use the deposit address of an exchange.** The tokens are minted to this address without any further question, and nobody can undo it. An exchange doesn't know these tokens, so there they are lost.
   - Copy the address from the wallet, with its capital and small letters. They are a checksum against typos, and without it the deposit is refused.
   - The minimum is 10 HIVE or 10 HBD. Smaller transfers and other memos are not processed or returned automatically.
   - Send an ordinary transfer. Recurrent transfers and transfers from savings are not processed or returned automatically either.
2. Operators detect the transfer and independently sign the same request.
3. When enough signatures are collected, a node sends them to the contract on Base and pays the gas. The user does nothing.
4. The contract verifies the signatures on-chain and then mints the wrapped tokens. Usually this is done a minute or two after the transfer.

**Fee:** the bridge keeps 0.3% of a deposit, rounded up to the next 0.001. A deposit of 10.000 HIVE gives 9.970 wHIVE. There is no fee in the other direction, only the gas of the burn.

If no node sends the mint, anyone can [do it](#sending-a-mint-yourself) for 30 days after the transfer. After that the contract refuses it, and the operators have to pay the whole deposit back by hand.

### B) Move from Base to Hive

1. User burns wrapped tokens in the contract on Base, at least 1 HIVE or 1 HBD, with `unwrap`. The `username` must be an existing Hive account.
2. Operators read the burn from the list in the contract once it is final, 13 to 33 minutes later, and prepare a Hive transfer.
3. When enough signatures are collected, a signed Hive transaction is broadcast to release funds.
4. The memo of that transfer is `BASE:<contract>:<number>`, with the position of the burn in the list of the contract (`id` in the event `Unwrap`), so every payout can be checked against its burn. To settle a burn by hand, operators must follow the steps in the README, otherwise it can be paid twice.

## Governance (How Rules Change)

- Operators can propose signer/threshold changes through governance memos.
- The votes are memos on Hive too. The nodes sign and share the signatures over P2P, for the treasury only after enough votes.
- Hive-side governance transactions are broadcast by the node once threshold is met.
- For governance of the contracts on Base, signatures are collected and then submitted on-chain by a transaction sender.
- One operator can pause the contracts at once. The end of a pause needs the threshold. The others can remove an operator during a pause, so nobody can keep the bridge paused alone.

## Public API

- `GET /` health, operators, thresholds, contracts and pending counts. `HEALTHY` means that both directions work for both tokens now, and no deposit or burn waits for too long
- `GET /status` only the health
- `GET /config` contracts, thresholds, treasury, the minimum and the fee
- `GET /pending-hive-wraps` deposits whose mint is not final yet, with their signatures
- `GET /pending-hive-wraps/<Hive username or address on Base>` only the ones of a user
- `GET /pending-hive-unwraps` burns which are not paid yet, who burned (`messenger`), and why
- `GET /peers` connected peer nodes
- `GET /proposals` governance proposals of the last day, with their votes and how they ended

The pending lists have pages with `limit` (100, at most 500), `offset` and `sort` (`desc` or `asc`). `X-Total-Count` is the number of all.

The fee of a deposit is `ceil(amount * wrap_fee_per_mille / 1000)`, with the amount in units of 0.001, so 10.001 HIVE are 10001 and the fee is 31. In the `data` of a deposit `fee` is already taken from `amount`.

All times are in milliseconds, only `deadline` is in seconds. What a node doesn't know yet after a start is `null` or missing.

### Sending a mint yourself

Find the deposit in `/pending-hive-wraps/<Hive username>` of a node. It stays there until its mint is final or an hour before the end of the 30 days. To know at once if it is minted, ask `hasMinted` of the contract.

Open the `contract` on [Basescan](https://basescan.org), for the testnet on [sepolia.basescan.org](https://sepolia.basescan.org), then Contract, Write Contract, `wrap`. `recipient` is the `address`, the others have the same names in `data`, and `signatures` is the whole list. Any wallet with some ETH on Base can send it, and the tokens always go to the `recipient`.
