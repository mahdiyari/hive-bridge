import { ethers } from 'ethers'

/** What we use of WrappedHive.sol */
export const wrappedHive = new ethers.Interface([
  'function getAllSigners() view returns (tuple(string username, address addr)[])',
  'function multisigThreshold() view returns (uint8)',
  'function paused() view returns (bool)',
  'function DOMAIN_SEPARATOR() view returns (bytes32)',
  'function lastProposal(bytes32 subject) view returns (uint256)',
  'function burnCount() view returns (uint256)',
  // The username is a string, which has the same bytes. But anyone can burn to bytes which
  // are not valid UTF-8, and reading those as a string throws
  'function getBurns(uint256 from, uint256 limit) view returns (tuple(address messenger, uint64 time, uint256 amount, bytes username)[])',
  'function wrap(address recipient, uint256 amount, string trxId, uint32 opInTrx, uint256 deadline, bytes[] signatures)',
  'function hasMinted(string trxId, uint32 opInTrx) view returns (bool)',
])
