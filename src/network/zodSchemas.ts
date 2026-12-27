import { z } from 'zod'
import { ProposalKey } from '@/types/governance.types'

const username = z.string().min(3).max(16)
const hiveSignature = z.string().length(130)

/**
 * All the messages of the P2P network. A node ignores the types and fields which it doesn't
 * know. Any other change here needs a newer minimum version
 */
const MessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('HELLO'),
    data: z.object({
      peerId: z.uuidv4(),
      port: z.number().int().min(1).max(65535),
      version: z.string(),
    }),
    private: z.literal(true),
  }),
  z.object({
    type: z.literal('HELLO_ACK'),
    data: z.object({
      peerId: z.uuidv4(),
      remoteId: z.uuidv4(),
      version: z.string(),
    }),
    private: z.literal(true),
  }),
  z.object({
    type: z.literal('WRAP_SIGNATURES'),
    data: z.object({
      msgHash: z.string(),
      operators: z.array(z.string()).min(1).max(50),
      signatures: z.array(z.string()).min(1).max(50),
    }),
    private: z.boolean(),
  }),
  z.object({
    type: z.literal('HIVE_SIGNATURES'),
    data: z.object({
      /** Of getAttempt() */
      key: z.string(),
      operators: z.array(username).min(1).max(50),
      signatures: z.array(hiveSignature).min(1).max(50),
    }),
    private: z.boolean(),
  }),
  z.object({
    type: z.literal('HEARTBEAT'),
    data: z.object({
      operator: username,
      peerId: z.uuidv4(),
      timestamp: z.int().positive(),
      signature: hiveSignature,
    }),
    private: z.literal(false),
  }),
  z.object({
    type: z.literal('PEER_LIST'),
    data: z.object({ peers: z.array(z.string()) }),
    private: z.literal(true),
  }),
  z.object({ type: z.literal('REQUEST_PEERS'), private: z.literal(true) }),
  z.object({
    type: z.literal('REQUEST_WRAP_SIGNATURES'),
    data: z.object({ msgHash: z.string() }),
    private: z.literal(true),
  }),
  z.object({
    type: z.literal('REQUEST_HIVE_SIGNATURES'),
    data: z.object({ key: z.string() }),
    private: z.literal(true),
  }),
  z.object({
    type: z.literal('GOVERNANCE'),
    data: z.object({
      proposalKey: z.string<ProposalKey>(),
      operator: username,
      signature: z.string(),
    }),
    private: z.boolean(),
  }),
  z.object({
    type: z.literal('REQUEST_GOVERNANCE'),
    data: z.object({ proposalKey: z.string<ProposalKey>() }),
    private: z.literal(true),
  }),
])

export const FullMessageSchema = z.intersection(
  MessageSchema,
  z.object({ timestamp: z.number().int() })
)

export type Message = z.infer<typeof MessageSchema>
export type FullMessage = z.infer<typeof FullMessageSchema>
