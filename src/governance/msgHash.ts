import { ChainService } from '@/types/chain.types'
import { InvalidProposal, parseThreshold, Proposal } from './Proposal'
import { getPublicActiveKeys, isHiveUsername } from '@/utils/hive.utils'

/** @throws InvalidProposal or RPC errors */
export const getChainMessageHash = async (
  chain: ChainService,
  { method, target, nonce }: Proposal
): Promise<string> => {
  switch (method) {
    case 'add-signer':
      const pubKeys = isHiveUsername(target)
        ? await getPublicActiveKeys(target)
        : undefined
      if (pubKeys?.length !== 1) {
        throw new InvalidProposal(`${target} must have one active key`)
      }
      return chain.hashAddSignerMsg(target, chain.toAddress(pubKeys[0]), nonce)
    case 'remove-signer':
      // The target is the username or the address. An operator who changed their key
      // can be in the contract twice and only the address tells which one to remove
      const matches = (await chain.readSigners()).filter(
        ([username, address]) =>
          username === target || address.toLowerCase() === target.toLowerCase()
      )
      if (matches.length !== 1) {
        throw new InvalidProposal(
          `${target} is ${matches.length} signers of the contract. If more than one, use the address`
        )
      }
      return chain.hashRemoveSignerMsg(matches[0][1], nonce)
    case 'update-threshold':
      const threshold = parseThreshold(target)
      if (threshold > (await chain.readSigners()).length) {
        throw new InvalidProposal(`threshold ${threshold} is more than signers`)
      }
      return chain.hashUpdateMultisigThresholdMsg(threshold, nonce)
    case 'pause':
    case 'unpause':
      // Signatures never expire on the contract, so a useless one can be used later
      if ((await chain.isPaused()) === (method === 'pause')) {
        throw new InvalidProposal(`the contract is already ${method}d`)
      }
      return method === 'pause'
        ? chain.hashPauseMsg(nonce)
        : chain.hashUnPauseMsg(nonce)
  }
}
