import { ChainService } from './chain.types'

export type ChainSymbolKey =
  | `${ChainService['name']}${ChainService['symbol']}`
  | 'HIVE'

export type ProposalKey = `${ChainSymbolKey}:${Method}:${string}:${number}`

export type Method =
  | 'add-signer'
  | 'remove-signer'
  | 'update-threshold'
  | 'pause'
  | 'unpause'

/**
 * What the function of the contract takes, besides the time and the signatures.
 * add-signer: address, username - remove-signer: username - update-threshold: threshold
 */
export type ContractArgs = (string | number)[]
