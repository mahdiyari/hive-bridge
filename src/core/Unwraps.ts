import { callRPC, PrivateKey, Transaction } from 'hive-tx'
import {
  getHiveSigners,
  hiveMultisigThreshold,
  operators,
} from '@/network/Operators'
import { logger } from '@/utils/logger'
import { config } from '@/core/config'
import { messageList } from '@/network/messageList'
import { verifyHiveSignature } from '@/utils/signature.utils'
import { SignatureResult } from './Signatures'
import { Unwrap } from './Unwrap'

const USERNAME = config.hive.operator.username
const ACTIVE_KEY = config.hive.operator.activeKey

class Unwraps {
  private readonly unwraps: Map<string, Unwrap> = new Map()

  constructor() {
    setInterval(() => {
      this.unwraps.forEach(async (unwrap, trxHash) => {
        unwrap.signatures.prune(getHiveSigners())
        if (unwrap.signatures.size >= hiveMultisigThreshold) {
          try {
            unwrap.trx.transaction!.signatures = unwrap.signatures.list
            await unwrap.trx.broadcast()
            this.unwraps.delete(trxHash)
            logger.debug(
              'Successful unwrap:',
              unwrap.trx.transaction?.operations[0]
            )
          } catch (e) {
            // hive-tx will catch and ignore the duplicate transaction error
            // we might enconter other errors here so log them for now
            logger.debug('Not a big deal I guess:', e)
          }
        } else {
          // Not enough signatures so request more
          messageList.REQUEST_HIVE_SIGNATURES(trxHash)
        }
      })
    }, 10_000)

    // Check and remove already unwrapped trxs
    setInterval(async () => {
      for (const [k, { txId }] of this.unwraps) {
        try {
          const res = await callRPC('condenser_api.get_transaction', [txId])
          if (res) {
            this.unwraps.delete(k)
          }
        } catch {}
      }
    }, 20_000)
  }

  public async addUnwrap(trxHash: string, trx: Transaction) {
    const unwrap = new Unwrap(trx)
    // Skip already broadcasted transactions
    try {
      await callRPC('condenser_api.get_transaction', [unwrap.txId])
      return
    } catch (e) {
      // Any other error doesn't tell if it was paid, so throw it to be retried
      if (!(e instanceof Error && e.message.includes('Unknown Transaction'))) {
        throw e
      }
    }
    this.unwraps.set(trxHash, unwrap)
    // Get the signatures which were shared before we knew this unwrap
    messageList.REQUEST_HIVE_SIGNATURES(trxHash)
    // If we are operator, sign and broadcast our signature
    if (ACTIVE_KEY && USERNAME) {
      const signature = PrivateKey.from(ACTIVE_KEY)
        .sign(unwrap.digest)
        .customToString()
      if (this.addSignature(USERNAME, trxHash, signature) === 'added') {
        messageList.HIVE_SIGNATURES({
          trxHash,
          operators: [USERNAME],
          signatures: [signature],
        })
      }
    }
  }

  public getUnwrap(trxHash: string) {
    return this.unwraps.get(trxHash)
  }

  /**
   * Verify the signature and add to the unwrap
   * @param operator Username of the signer
   * @param trxHash Transaction hash of the burn/unwrap
   * @param signature Hive signature
   */
  public addSignature(
    operator: string,
    trxHash: string,
    signature: string
  ): SignatureResult {
    const unwrap = this.unwraps.get(trxHash)
    const signer = operators.get(operator)?.publicKey
    // Recovering a key is slow so do every other check first
    if (!unwrap || !signer || unwrap.signatures.has(operator)) {
      return 'ignored'
    }
    const valid = verifyHiveSignature(signature, unwrap.digest, signer)
    if (!valid) {
      return 'invalid'
    }
    unwrap.signatures.set(operator, { signer, signature: valid })
    return 'added'
  }

  public getAllUnwraps() {
    return this.unwraps
  }
}

export const pendingUnwraps = new Unwraps()
