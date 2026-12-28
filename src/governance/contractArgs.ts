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
      if (!(await chain.readSigners()).some(([name]) => name === target)) {
        throw new InvalidProposal(`${target} is not a signer of the contract`)
      }
      return [target]
    case 'update-threshold':
      const threshold = parseThreshold(target)
      if (threshold > (await chain.readSigners()).length) {
        throw new InvalidProposal(`threshold ${threshold} is more than signers`)
      }
      return [threshold]
    case 'pause':
    case 'unpause':
      // Also a pause during a pause, because it stops the older votes for the end. And
      // signatures for an end without a pause are useless after the next pause starts
      return []
  }
}
