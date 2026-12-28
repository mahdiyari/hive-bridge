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

One operator is enough, and it stops all claims, burns and transfers. There are two contracts, so do every step for both.

1. From your operator account send 0.001 HIVE to `bridge4` twice, with these memos, not encrypted:
   - `governance:ETHHIVE:start:pause:null:0`
   - `governance:ETHHBD:start:pause:null:0`
2. Some seconds later `/proposals` of your node has both. If there are several for one contract, take the newest `createdAt`. Copy `createdAt` and your signature from `signatures`.
3. Open the contract on Etherscan (the addresses are in `/config`), then Contract, Write Contract, `pause`. `startedAt` is `createdAt` without the last three zeros, and `signatures` is `["0x..."]`. Any wallet with some ETH can send it. If it is refused with `InvalidProposalTime`, wait 15 seconds and try again.
4. Check that both transactions succeeded, and that `paused` in Read Contract says true on both contracts. During a pause `paused` is already true and proves nothing, so then only the transactions count.

If there is a new danger during a pause, do the same again at once: it stops the older votes for the end. What to do after that is in the [README of the contract](https://github.com/mahdiyari/hive-bridge-eth).

## Paying a burn by hand

`status` in `/pending-hive-unwraps` tells why a burn is not paid yet. The nodes go on by themselves when that is solved, so pay only the ones with `pay by hand`. The list has pages of up to 500 burns (`?limit=500&offset=500`), and `X-Total-Count` is the number of all.

1. From now on until step 5 is done, no operator starts or restarts a node, because it checks the burn again and can pay it too. Docker restarts a node by itself after a crash (`restart: unless-stopped` in `compose.yaml`), so first turn that off everywhere: `docker update --restart=no hive-bridge`.
2. Save the list of every node. The ones which run for more than 24 hours (`uptime_ms` at `GET /`) and list the burn with `pay by hand` can go on. Stop all the others, and wait until each of them is stopped for 24 hours, because until then anyone can broadcast a payout which it signed. If operators can't be reached, go on only if they are fewer than the threshold of the treasury, because alone they can't pay.
3. Directly before you pay, check that the treasury didn't pay the burn already, and that no node started since step 1 (`uptime_ms`). If one did, begin again.
4. Pay from the treasury account with exactly the `memo` of the list, not encrypted, also if you pay to another account. With any other sender or memo the nodes can pay it again.
5. Wait until a block explorer shows the payment as irreversible, and then 10 more minutes. If it doesn't appear, wait until its transaction expired, and then go back to step 3. At the end start the stopped nodes, and turn the restarts on again: `docker update --restart=unless-stopped hive-bridge`.

A node which starts shows unpaid burns older than 8 days as `pay by hand`, and doesn't know the ones older than 30 days.

## Burns older than 8 days

A running node pays a burn however old it is. A node which starts doesn't pay the ones older than 8 days, for example the last ones before a long pause. To let the nodes pay them:

1. Look up all the older burns on Ethereum and all the transfers of the treasury on Hive. The nodes will pay every burn without a transfer with its own memo `ETH:<transaction hash>:<log index>`, so continue only if none of them was paid in another way.
2. Set `burnCutoff` in `/src/core/config.ts` to a day more than the age of the oldest one, and start enough nodes for the threshold of the treasury again with `docker compose up --build -d`. A restart changes nothing, because the file is inside the image. Their `ETH_NODES` must have the events of that time.
3. After the payouts, set it back and start them again in the same way.

## Paying a deposit back by hand

A deposit can be claimed until its `deadline` in `/pending-hive-wraps`, 30 days after its block on Hive. The nodes offer it until an hour before that, and then they log what is needed here (`we saw no claim yet`). The deposit can be claimed all the same, so never skip step 2. Never pay it back before the deadline, because its signatures are public. After the deadline the contract refuses every claim, also after a pause. So a deposit whose deadline ends in a long pause is paid back like this, and nobody has to end the pause for it.

1. Wait until a day after the deadline. If Ethereum has problems, also wait until its newest finalized block is from after the deadline.
2. Look up `hasMinted` with the transaction (in lowercase) and the position of the transfer in it (0 for the first operation), on the contract of this token. If the contract was replaced since the deposit, look it up on the old one too. If one of them says true, the deposit is claimed. The contract of the other token, a wrong transaction and a wrong position say false too, so check all three again.
3. Check that the treasury didn't send a transfer with the memo `refund:<transaction>:<position>` yet, and that no other operator has started one. Then send the same amount with this memo back to the account which made the deposit. If that is an exchange, first ask the user what to do, because it needs the memo of the user and loses the money otherwise. If you pay without the `refund:` memo, first tell all the other operators.
4. Wait until a block explorer shows the payment as irreversible. If it doesn't appear, wait until its transaction expired, and then go back to step 3.

The same steps are for a deposit which the nodes ignored (`Ignored deposit` in the log). Don't pay it back earlier either, because until the deadline a newer version of the node could accept it.

## Running a node

```sh
git clone https://github.com/mahdiyari/hive-bridge.git
cd hive-bridge
cp .env.example .env
```

Fill in `.env`, which explains every setting. The other operators must reach the port, the clock must be right (NTP), and the system needs IPv4, because GitHub and some of the RPC nodes don't support IPv6. Then start it:

- With Docker: `docker compose up --build -d`. `docker compose logs -f` shows the log
- With Node.js 22 or newer and `openssl`: `npm ci` and `npm start`. Something must start it again after a crash

Do the same again after every change of a setting and every update (`git pull`), because `docker compose restart` keeps the old ones. Never do it while someone [pays a burn by hand](#paying-a-burn-by-hand).

### Is it working?

About 5 minutes later, `curl -k https://localhost:3018` must show your operator as `CONNECTED`, and the log must not say that your key is not a signer. The certificate is self-signed, so browsers warn. `bridge_health` is about the whole bridge, also if only your node has a problem. If it is not `HEALTHY`, then

- a time in `last_polls` is older than 5 minutes, and the log says why,
- too few operators are `CONNECTED` with the key which the contracts know,
- a contract is `paused`, or
- a burn waits for more than an hour, and its `status` in `/pending-hive-unwraps` says why.

### Resource credits of the treasury

Every payout costs the treasury about 150 million RC. Without Hive Power it has enough for about 33 payouts, and after that for one every 3.6 hours. Anyone can use them up with tiny burns, and then all payouts wait. So give the treasury Hive Power or delegate RC to it: 1,000 HP are enough for about 10,000 payouts at once and 2,000 per day.

## Changing the operators, a key or the threshold

The operators vote three times about every change: for `HIVE` (the treasury), `ETHHIVE` and `ETHHBD` (the contracts). To vote, send 0.001 HIVE from your operator account to `bridge4` with a memo, not encrypted:

- Start, which is also your vote: `governance:HIVE:start:add-signer:alice:0`
- Vote for it within a day: `governance:HIVE:vote:add-signer:alice:<blockNum>`, with the `blockNum` from `/proposals`

The others are `remove-signer:alice`, `update-threshold:3` and, only for the contracts, `unpause:null`. How many votes are needed is in the [README of the contract](https://github.com/mahdiyari/hive-bridge-eth), and the nodes use the same rules for the treasury. `status` in `/proposals` tells what is missing and how a vote ended.

- `HIVE`: the nodes do the change after enough votes. Start only one at a time, because all the others end with it and must be started again.
- Contracts: when `status` is `ready`, send it like a pause, but with `addSigner`, `removeSigner`, `updateMultisigThreshold` or `unpause`, everything from `args`, and all the `signatures`.

Keep the threshold at more than half of the operators, but not all of them, in all three places. Otherwise half of them can act alone, or one lost key blocks everything. The nodes only log a warning about it.

**Add an operator:** they need one active key, which no other operator has, and nothing else in the active authority. Vote `add-signer`. They start their node, and when `GET /` shows them as `CONNECTED`, vote for a higher threshold if it isn't more than half anymore. To replace an operator, first add the new one.

**Remove an operator:** vote `remove-signer`. The votes change only the active authority of the treasury. If the operator is also in its owner or posting authority, the nodes log a warning, and you have to change that by hand.

**Replace a key:**

1. Change the active key on Hive. Keep the node with the old key, and start a second one with the new key and another `PORT`. So both the treasury and the contracts still get the signatures.
2. When `GET /` shows the operator as `CONNECTED`, ask them outside of Hive if it was them. Then vote `add-signer` with the same name, only for the two contracts. `replaces` in `/proposals` is the old address.
3. After both are executed, stop the old node.

**Stolen key:** first pause both contracts. Change the key with the owner key and go on as above without the old node, or remove the operator. End the pause only after that.

## Replacing a contract

A node ignores the deposits and votes from before the genesis of a contract. In another order, or with an old genesis, a deposit can be claimed on both contracts.

1. [Deploy](https://github.com/mahdiyari/hive-bridge-eth#deployment) the new contract.
2. [Pause](#pausing-in-an-emergency) the old one for good, and wait 20 minutes until that is final.
3. Save `/pending-hive-unwraps` of a node and stop all the nodes. Only then set the new address in `/src/core/config.ts`, and the newest block of Hive (not of Ethereum) as its genesis. Start all of them with this same commit. `/pending-hive-wraps` must not have an older deposit of this token now.
4. Settle by hand what is open on the old contract. The log of a new node names the older deposits (`Ignored deposit`): [pay them back](#paying-a-deposit-back-by-hand) if nobody claimed them. The burns are in the saved list: pay them with their `memo`, at the earliest 24 hours after step 3, because until then anyone can broadcast a payout which the nodes signed before.

## Development

`npm run typecheck` and `npm test` need no network. To add a new chain or L2, implement `ChainService` like `/src/blockchain/ethereum/EthereumService.ts` and add it in `/src/blockchain/index.ts`.
