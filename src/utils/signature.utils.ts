import { ethers } from 'ethers'
import { Signature } from 'hive-tx'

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
    const s = ethers.toBigInt(data.slice(32))
    if (s > ethers.N / 2n) {
      const low = ethers.toBeHex(ethers.N - s, 32)
      data = ethers.getBytes(ethers.concat([data.slice(0, 32), low]))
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
