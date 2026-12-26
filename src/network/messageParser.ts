import { messageHash } from '@/utils/p2p.utils'
import { FullMessageSchema } from './zodSchemas'

/** Throws on anything which is not a valid message */
export const messageParser = (json: string) => {
  // Zod drops the unknown keys, also the dangerous ones like __proto__
  const parsed = FullMessageSchema.parse(JSON.parse(json))
  const { hash, ...message } = parsed
  // A wrong hash could hide the real message which has that hash
  if (hash !== messageHash(message)) {
    throw new Error('Bad message checksum')
  }
  return parsed
}
