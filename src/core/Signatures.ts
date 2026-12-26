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
