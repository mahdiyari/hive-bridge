import { secp256k1 } from '@noble/curves/secp256k1.js'
import { Signature } from 'hive-tx'

const N = secp256k1.Point.Fn.ORDER

/**
 * Verify a Hive signature.
 * Anyone can turn a signature (r, s) into (r, n - s), which has the same signer
 * but makes Hive reject the whole transaction. So never store the received string
 * @returns The canonical form or undefined if publicKey didn't make the signature
 */
export const verifyHiveSignature = (
  signature: string,
  digest: Uint8Array,
  publicKey: string
) => {
  try {
    let { data, recovery } = Signature.from(signature)
    const { r, s } = secp256k1.Signature.fromBytes(data, 'compact')
    if (s > N / 2n) {
      data = new secp256k1.Signature(r, N - s).toBytes('compact')
      recovery ^= 1
    }
    const canonical = new Signature(data, recovery)
    if (canonical.getPublicKey(digest).toString() === publicKey) {
      return canonical.customToString()
    }
  } catch {
    // Badly formatted signature
  }
}
