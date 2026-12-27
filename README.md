# hive-bridge

A bridge that moves HIVE and HBD between Hive and Ethereum. Each operator runs this
node. The nodes watch both chains, share signatures peer to peer, and move funds only
when enough operators have signed.

**Status:** running on the Sepolia testnet. The mainnet launch is on hold because of
open questions about its effectiveness in the current market, not because of the software.

- [How it works](docs/public-bridge-explainer.md)
- [Ethereum contract](https://github.com/mahdiyari/hive-bridge-eth) (Solidity, with tests)

```sh
cp .env.example .env
```

### option 1:

```sh
docker compose up --build -d
```

### option 2:

```sh
# node v22
npm install
npm run start
```

---

### Upgrading to 1.0.0-beta.3

From the Ethereum block `logIndexFromBlock` in `/src/core/config.ts`, the payout of a burn has another memo.
Nodes which don't agree on that block can pay the same burn twice, so:

1. Set the threshold of the treasury to more than half of the operators.
2. Release with a block about two weeks ahead. Operators can upgrade one by one before that block.
3. One day before the block, check `version` at `GET /` of every operator. Continue only if the operators with the old version are fewer than the threshold, and the upgraded ones are enough to reach it.
4. Otherwise release a later block with a new version number, before the current block arrives, and check the versions again.
5. After the block, never install an older version or one with a later block.

A burn which was paid by hand in the last 7 days with a different memo will be paid again.

### Paying a burn by hand:

Anyone can broadcast a payout which is already signed until it expires, even if all the nodes are stopped. So:

1. Save `/pending-hive-unwraps` of a node and look up every `trxHash` on Ethereum for the date, recipient and amount (`timestamp` is not the date of the burn). After a restart the nodes don't remember burns older than 7 days, so pay by hand also the ones which will be older by then.
2. Stop the nodes of all operators and wait 24 hours.
3. Check that the treasury didn't pay the burn already.
4. Pay from the treasury account with exactly the memo `ETH:<transaction hash>:<log index>`, not encrypted. For a burn before `logIndexFromBlock` it is `ETH:<transaction hash>`. With any other sender or memo the nodes pay it again.
5. Wait 10 minutes after the payment before you start the nodes, because some Hive nodes show it late.

### Deposits older than 7 days:

A running node offers a deposit until it is claimed, however old it gets. A node which starts only knows the claims of the last 7 days, so it refuses older deposits. The signatures never expire: if you pay such a deposit back, the user can still claim it too. So:

1. Look up on Ethereum with `hasMinted` of the contract if the deposit is claimed.
2. If not, set `wrapCutoff` in `/src/core/config.ts` to a day more than the age of the deposit and restart enough nodes for the threshold of the contract. Their `ETH_NODES` must have the events of that time.
3. These nodes also read the burns of that time again. A burn which was paid by hand with a different memo than above will be paid again.
4. After the claim, set it back.

---

### IPv6-only systems:

The software "works" on IPv6-only systems and has proper IPv6 handling but the problem can be the blockchain RPC nodes. Not all of them support IPv6 and that can cause serious problems. This ignores the fact that you can't even download this repository on IPv6-only systems because GitHub doesn't support IPv6 as of 2026. So the recommendation is to have IPv4 connectivity.

---

# Development

To add a new chain or L2, take inspiration from `/src/blockchain/ethereum/EthereumService.ts`.  
All blockchain services must satisfy `ChainService` interface and initiated in `/src/blockchain/index.ts`.  
Configs are located at `/src/core/config.ts`.
