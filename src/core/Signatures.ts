import { operators } from '@/network/Operators'
import { ChainService } from '@/types/chain.types'
import { verifyHiveSignature } from '@/utils/signature.utils'

/** Verified signatures by operator username */
export class Signatures extends Map<
  string,
  {
    /** Hive public key or chain address which made the signature */
    signer: string
    signature: string
  }
> {
  get operators() {
    return [...this.keys()]
  }

  get list() {
    return [...this.values()].map(({ signature }) => signature)
  }

  /** Hive rejects a transaction with two signatures of the same key */
  get onePerKey() {
    const byKey = new Map(
      [...this.values()].map((s) => [s.signer, s.signature])
    )
    return [...byKey.values()]
  }

  /** To share ours, because peers repeat a message only if every signature in it is new */
  only(operator: string) {
    return new Signatures([[operator, this.get(operator)!]])
  }

  /** Add the signature of a Hive transaction */
  addForHive(
    digest: Uint8Array,
    operator: string,
    signature: string
  ): SignatureResult {
    const signer = operators.get(operator)?.publicKey
    // Recovering a key is slow so do every other check first
    if (!signer || this.has(operator)) {
      return 'ignored'
    }
    const valid = verifyHiveSignature(signature, digest, signer)
    if (!valid) {
      return 'invalid'
    }
    this.set(operator, { signer, signature: valid })
    return 'added'
  }

  /**
   * Add the signature of a message for a contract - throws on RPC errors.
   * The Hive key of an operator can differ from the signer in the contract
   */
  async addForChain(
    chain: ChainService,
    msgHash: string,
    operator: string,
    signature: string
  ): Promise<SignatureResult> {
    const signers = await chain.getSigners()
    // Recovering an address is slow so do every other check first
    if (
      this.has(operator) ||
      !signers.some(([username]) => username === operator)
    ) {
      return 'ignored'
    }
    const recovered = chain.recoverSignature(msgHash, signature)
    if (
      !recovered ||
      !signers.some(([u, a]) => u === operator && a === recovered.signer)
    ) {
      return 'invalid'
    }
    this.set(operator, recovered)
    return 'added'
  }

  /** Drop the signatures of removed operators and replaced keys */
  prune(signers: [username: string, signer: string][]) {
    for (const [operator, { signer }] of this) {
      if (!signers.some((s) => s[0] === operator && s[1] === signer)) {
        this.delete(operator)
      }
    }
  }
}

/**
 * ignored: nothing was checked - unknown item or operator, or already signed
 * invalid: the operator didn't make this signature
 */
export type SignatureResult = 'added' | 'ignored' | 'invalid'
