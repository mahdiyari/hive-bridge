# hive-bridge

A bridge that moves HIVE and HBD between Hive and Ethereum. Each operator runs this
node. The nodes watch both chains, share signatures peer to peer, and move funds only
when enough operators have signed.

**Status:** running on the Sepolia testnet. The mainnet launch is on hold because of
open questions about its effectiveness in the current market, not because of the software.

- [How it works, and the API](docs/public-bridge-explainer.md)
- [Ethereum contract](https://github.com/mahdiyari/hive-bridge-eth) (Solidity, with tests)

**When something is wrong:**

- Stolen keys, wrong claims or wrong payouts: [pause](#pausing-in-an-emergency) at once, then [replace the keys](#changing-the-operators-a-key-or-the-threshold)
- Burns with `pay by hand`: [pay them](#paying-a-burn-by-hand), or after a long pause [let the nodes do it](#burns-older-than-8-days)
- Deposits which nobody claimed: [pay them back](#paying-a-deposit-back-by-hand), but not before the deadline
- `bridge_health` is not `HEALTHY`: [the reasons](#is-it-working)

## Pausing in an emergency

One operator is enough, and it stops all claims, burns and transfers. Do every step for both contracts.

1. From your operator account send 0.001 HIVE to `bridge4` twice, with these memos, not encrypted:
   - `governance:ETHHIVE:start:pause:null:0`
   - `governance:ETHHBD:start:pause:null:0`
2. Some seconds later `/proposals` of your node has both. Copy `createdAt` and your signature from `signatures`, of the newest one for each contract. If your node doesn't show them within a minute, another operator does it at once.
3. Open the contract on Etherscan (the addresses are in `/config`), then Contract, Write Contract, `pause`. `startedAt` is `createdAt` without the last three zeros, and `signatures` is `["0x..."]`. Any wallet with some ETH can send it. After `InvalidProposalTime` wait 15 seconds and try again.
4. Check that both transactions succeeded, and that `paused` in Read Contract says true on both. During a pause only the transactions prove it.

If there is a new danger during a pause, do the same again at once: it stops the older votes for the end. What to do after that is in the [README of the contract](https://github.com/mahdiyari/hive-bridge-eth).

## Paying a burn by hand

Pay only burns whose `status` in `/pending-hive-unwraps?limit=500` says `pay by hand`. The others tell what they wait for, and the nodes go on by themselves. `X-Total-Count` is the number of all, and `&offset=500` shows the next page.

1. Until step 5 is done, no operator starts or restarts a node, because it would check the burn again and can pay it too. Docker does it after a crash, so first turn that off everywhere: `docker update --restart=no hive-bridge`.
2. Save the list of every node. The ones which run for more than 24 hours (`uptime_ms` at `GET /`) and list the burn with `pay by hand` can go on. Stop all the others for 24 hours, because until then anyone can broadcast a payout which they signed. If operators can't be reached, go on only if they are fewer than the threshold of the treasury.
3. Directly before you pay, check that the treasury didn't pay the burn already, and that no node started since step 1. If one did, begin again.
4. Pay from the treasury account with exactly the `memo` of the list, not encrypted, also if you pay to another account. With any other sender or memo the nodes can pay it again.
5. Wait until a block explorer shows the payment as irreversible, and then 10 more minutes. If it doesn't appear, wait until its transaction expired, and go back to step 3. At the end start the stopped nodes, and turn the restarts on again: `docker update --restart=unless-stopped hive-bridge`.

## Burns older than 8 days

A running node pays a burn however old it is. A node which starts shows the ones older than 8 days as `pay by hand`, for example the last ones before a long pause, and doesn't know the ones older than 30 days. To let the nodes pay them:

1. Look up all the older burns on Ethereum and all the transfers of the treasury on Hive. The nodes will pay every burn without a transfer with its own memo `ETH:<transaction hash>:<log index>`, so continue only if none of them was paid in another way.
2. Set `burnCutoff` in `/src/core/config.ts` to a day more than the age of the oldest one, and [start](#running-a-node) enough nodes for the threshold of the treasury again. Their `ETH_NODES` must have the events of that time.
3. After the payouts, set it back and start them again.

## Paying a deposit back by hand

A deposit can be claimed until its `deadline` in `/pending-hive-wraps`, 30 days after its block on Hive. The nodes stop showing it an hour earlier and log what is needed here (`we saw no claim yet`). Never pay it back before the deadline, because its signatures are public. After it the contract refuses every claim, also after a pause, so nobody has to end a pause for it.

1. Wait until a day after the deadline. If Ethereum has problems, also wait until its newest finalized block is from after the deadline.
2. Look up `hasMinted` with the transaction (in lowercase) and the position of the transfer in it (0 for the first operation), on the contract of this token and on every older one which it replaced since the deposit. If one says true, the deposit is claimed. A wrong contract, transaction or position says false too, so check all three again.
3. Check that the treasury didn't send a transfer with the memo `refund:<transaction>:<position>` yet, and that no other operator has started one. Then send the same amount with this memo back to the account which made the deposit. An exchange needs the memo of its user instead, otherwise the money is lost: ask the user, and tell all the other operators before you pay.
4. Wait until a block explorer shows the payment as irreversible. If it doesn't appear, wait until its transaction expired, and go back to step 3.

After an outage of all the nodes, also look through the transfers to the treasury of that time: a deposit whose 30 days ended then gives no line in the log.

The same steps, also the wait, are for a deposit which the nodes ignored (`Ignored deposit` in the log), because until the deadline a newer version of the node could accept it.

## Running a node

```sh
git clone https://github.com/mahdiyari/hive-bridge.git
cd hive-bridge
cp .env.example .env
```

Fill in `.env`, which explains every setting. The other operators must reach the port, the clock must be right (NTP), and the system needs IPv4. Then start it:

- With Docker: `docker compose up --build -d`. `docker compose logs -f` shows the log
- With Node.js 22 or newer and `openssl`: `npm ci` and `npm start`. Something must start it again after a crash

Do the same after every change of a setting or a file and every update (`git pull`), because `docker compose restart` keeps the old ones. Never do it while someone [pays a burn by hand](#paying-a-burn-by-hand).

### Is it working?

About 5 minutes later, `curl -k https://localhost:3018` must show your operator as `CONNECTED`, and the log must not say that your key is not a signer. `bridge_health` is about the whole bridge. If it is not `HEALTHY`, then

- a time in `last_polls` is older than 5 minutes, and the log says why,
- too few operators are `CONNECTED` with the key which the contracts know. A node which can't read one of the chains is not `CONNECTED` either,
- a contract is `paused`, or
- a burn waits for more than an hour, and its `status` in `/pending-hive-unwraps` says why.

### Resource credits of the treasury

Every payout costs the treasury about 150 million RC. Without Hive Power that is about 33 payouts, and then one every 3.6 hours. Anyone can use them up with tiny burns, and then all payouts wait. So give it Hive Power or delegate RC to it: 1,000 HP are enough for about 10,000 payouts at once and 2,000 per day.

## Changing the operators, a key or the threshold

Every change needs three votes: for `HIVE` (the treasury), `ETHHIVE` and `ETHHBD` (the contracts). To vote, send 0.001 HIVE from your operator account to `bridge4` with a memo, not encrypted:

- Start, which is also your vote: `governance:HIVE:start:add-signer:alice:0`
- Vote for it within a day: `governance:HIVE:vote:add-signer:alice:<blockNum>`, with the `blockNum` from `/proposals`

The others are `remove-signer:alice`, `update-threshold:3` and, only for the contracts, `unpause:null`. How many votes are needed is in the [README of the contract](https://github.com/mahdiyari/hive-bridge-eth), and it is the same for the treasury. `status` in `/proposals` tells what is missing and how a vote ended.

- `HIVE`: the nodes do the change after enough votes. Start only one at a time, because all the others end with it. If it waits for signatures because the node of a voter is offline, one more operator votes for it.
- Contracts: when `status` is `ready`, send it like a pause, but with `addSigner`, `removeSigner`, `updateMultisigThreshold` or `unpause`, everything from `args`, and all the `signatures`.

Keep the threshold at more than half of the operators, but not all of them, in all three places. Otherwise half of them can act alone, or one lost key blocks everything. The nodes only log a warning about it.

**Add an operator:** they need one active key, which no other operator has, and nothing else in the active authority. Vote `add-signer`. When their node runs and `GET /` shows them as `CONNECTED`, vote for a higher threshold if it isn't more than half anymore. To replace an operator, first add the new one.

**Remove an operator:** vote `remove-signer`. If the operator is also in the owner or posting authority of the treasury, the nodes log a warning, and you have to change that by hand. For 30 days after a change of the owner authority, the old owner key together with the recovery account can still take the account back.

**Replace a key:**

1. Change the active key on Hive. Keep the node with the old key, although its log says that the others ignore it, and start a second one with the new key and another `PORT`. So both the treasury and the contracts still get the signatures. With Docker the second one needs a clone in a folder with another name, and another `container_name` in its `compose.yaml`. In the same folder it would replace the old one.
2. When `GET /` shows the operator as `CONNECTED`, ask them outside of Hive if it was them. Then vote `add-signer` with the same name, only for the two contracts. `replaces` in `/proposals` is the old address.
3. After both are executed, stop the old node.

**Stolen key:** first pause both contracts. Change the key with the owner key and go on as above without the old node, or remove the operator. End the pause only after that.

## Replacing a contract

In another order, or with an old genesis, a deposit can be claimed on both contracts.

1. [Deploy](https://github.com/mahdiyari/hive-bridge-eth#deployment) the new contract.
2. [Pause](#pausing-in-an-emergency) the old one for good, and wait 20 minutes until that is final.
3. Save all pages of `/pending-hive-unwraps?limit=500` of a node and stop all the nodes. Only then set the new address in `/src/core/config.ts`, and the newest block of Hive (not of Ethereum) as its genesis. Start all of them with this same commit. `/pending-hive-wraps` must not have an older deposit of this token now.
4. The log of a new node names the deposits of the 30 days before the genesis (`Ignored deposit`): [pay them back](#paying-a-deposit-back-by-hand) if nobody claimed them. Pay the burns in the saved list with their `memo`, at the earliest 24 hours after step 3, because until then anyone can broadcast a payout which the nodes signed before.

## Development

`npm run typecheck` and `npm test` need no network. To add a new chain or L2, implement `ChainService` like `/src/blockchain/ethereum/EthereumService.ts` and add it in `/src/blockchain/index.ts`.
