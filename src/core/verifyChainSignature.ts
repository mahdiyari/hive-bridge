import { ChainService } from '@/types/chain.types'
import { SignatureResult, Signatures } from './Signatures'

/**
 * Verify a signature against the current signers of the contract and store it.
 * The Hive key of an operator can differ from the signer in the contract
 */
export const verifyChainSignature = async (
  chain: ChainService,
  msgHash: string,
  signature: string,
  operator: string,
  signatures: Signatures
): Promise<SignatureResult> => {
  const signers = await chain.getSigners()
  // Recovering an address is slow so check the username first
  if (!signers.some(([username]) => username === operator)) {
    return 'ignored'
  }
  const recovered = chain.recoverSignature(msgHash, signature)
  if (
    !recovered ||
    !signers.some(([u, a]) => u === operator && a === recovered.signer)
  ) {
    return 'invalid'
  }
  signatures.set(operator, recovered)
  return 'added'
}
