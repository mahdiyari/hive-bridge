import { ethers } from 'ethers'

// The username is a string, which has the same bytes. But anyone can burn to bytes which are
// not valid UTF-8, and reading those as a string throws
const BURN =
  'tuple(address messenger, uint64 time, uint256 amount, bytes username)'

/** What we use of WrappedHive.sol */
export const wrappedHive = new ethers.Interface([
  'function getAllSigners() view returns (tuple(string username, address addr)[])',
  'function multisigThreshold() view returns (uint8)',
  'function paused() view returns (bool)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function lastProposal(bytes32 subject) view returns (uint256)',
  'function burnCount() view returns (uint256)',
  `function getBurns(uint256 from, uint256 limit) view returns (${BURN}[])`,
  'function wrap(address recipient, uint256 amount, string trxId, uint32 opInTrx, uint256 deadline, bytes[] signatures)',
  'function hasMinted(string trxId, uint32 opInTrx) view returns (bool)',
  // Why it can refuse a mint, for the log
  'error NotEnoughSignatures()',
  'error DepositExpired()',
  'error AlreadyMinted()',
  'error EnforcedPause()',
])

const WORD = 64 // Letters of 32 bytes

/**
 * The bytes of every burn in the answer of getBurns(), none if there is no contract. Decode
 * only those which more than half of the nodes gave: in a small answer of a bad node all the
 * burns can point to the same big username, and decoding that takes minutes
 */
export const splitBurns = (answer: string, limit: number) => {
  // 0x, the position of the list, its length, the position of each burn, the burns
  const length = Number('0x' + answer.slice(2 + WORD, 2 + 2 * WORD))
  const list = answer.slice(2 + 2 * WORD)
  const starts = Array.from(
    { length: Math.min(length, limit) },
    (_, i) => 2 * Number('0x' + list.slice(i * WORD, (i + 1) * WORD))
  )
  return starts.map((start, i) => list.slice(start, starts[i + 1]))
}

export const decodeBurn = (bytes: string): ethers.Result =>
  ethers.AbiCoder.defaultAbiCoder().decode(
    [BURN],
    ethers.concat([ethers.toBeHex(32, 32), '0x' + bytes])
  )[0]
