import { ChainService } from '@/types/chain.types'
import { ContractArgs } from '@/types/governance.types'
import { InvalidProposal, parseThreshold, Proposal } from './Proposal'
import { getPublicActiveKeys, isHiveUsername } from '@/utils/hive.utils'

/** @throws InvalidProposal or RPC errors */
export const getContractArgs = async (
  chain: ChainService,
  { method, target }: Proposal
): Promise<ContractArgs> => {
  switch (method) {
    case 'add-signer':
      const pubKeys = isHiveUsername(target)
        ? await getPublicActiveKeys(target)
        : undefined
      if (pubKeys?.length !== 1) {
        throw new InvalidProposal(`${target} must have one active key`)
      }
      return [chain.toAddress(pubKeys[0]), target]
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
      return [matches[0][1]]
    case 'update-threshold':
      const threshold = parseThreshold(target)
      if (threshold > (await chain.readSigners()).length) {
        throw new InvalidProposal(`threshold ${threshold} is more than signers`)
      }
      return [threshold]
    case 'pause':
    case 'unpause':
      // The contract refuses it now, but the signatures can be used later on the same day
      if ((await chain.isPaused()) === (method === 'pause')) {
        throw new InvalidProposal(`the contract is already ${method}d`)
      }
      return []
  }
}
