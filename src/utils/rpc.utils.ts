import axios from 'axios'
import { majority } from '@/core/config'
import { logger } from '@/utils/logger'
import { sleep } from '@/utils/time.utils'

interface CallOptions {
  /** Stops the call when the answer is not needed anymore */
  signal?: AbortSignal
  timeout?: number
  maxContentLength?: number
}

/** Only the host, because the path of a node can have an API key */
export const nodeName = (node: string) => new URL(node).host

/** Ask one node, and once more if it doesn't answer - what it says can be wrong */
export const callNode = async (
  node: string,
  method: string,
  params: any[],
  { signal, timeout = 5_000, maxContentLength = 20_000_000 }: CallOptions = {}
) => {
  const request = () => {
    signal?.throwIfAborted()
    // Not AbortSignal.any(), because some versions of Node.js lose a timeout in it
    const stop = new AbortController()
    const abort = () => stop.abort()
    signal?.addEventListener('abort', abort)
    AbortSignal.timeout(timeout).addEventListener('abort', abort)
    return axios.post(
      node,
      { jsonrpc: '2.0', id: 1, method, params },
      { signal: stop.signal, maxContentLength }
    )
  }
  const { data } = await request()
    .catch(() => sleep(1_000).then(request))
    .catch((e) => {
      // Not the same error, because it has the whole URL. A failed connection has the
      // address in its message too, and the reason of an unpaid burn is public
      throw new Error(
        axios.isCancel(e)
          ? `no answer in ${timeout / 1000} seconds`
          : e.cause?.code ?? e.message
      )
    })
  if (data?.result === undefined) {
    throw new Error(String(data?.error?.message ?? 'bad answer').slice(0, 300))
  }
  return data.result
}

/**
 * Ask all the nodes at once. An answer counts when more than half of all the nodes gave
 * exactly the same one, so a node which fails agrees with nobody. Use it for everything
 * that decides what we sign - throws as soon as no answer can reach that anymore
 * @param question What we ask, for the logs
 * @param ask Gets the answer of one node. It must return only what we use, because the
 * nodes can differ in the rest, and pass the signal to callNode(). The signal stops the
 * other calls after the decision, otherwise a bad node could fill the memory with
 * answers which nobody waits for
 */
export const askMajority = <T>(
  nodes: string[],
  question: string,
  ask: (node: string, signal: AbortSignal) => Promise<T>
) => {
  const needed = majority(nodes)
  const votes: Map<string, number> = new Map()
  const said = new Map(nodes.map((node) => [nodeName(node), 'no answer yet']))
  let open = nodes.length
  const stop = new AbortController()
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  nodes.forEach(async (node) => {
    try {
      const answer = await ask(node, stop.signal)
      const json = JSON.stringify(answer)
      const count = (votes.get(json) ?? 0) + 1
      votes.set(json, count)
      said.set(nodeName(node), json.slice(0, 100))
      if (count === needed) {
        resolve(answer)
      }
    } catch (e) {
      // We stopped it, so it says nothing about the node
      if (stop.signal.aborted) {
        return
      }
      const { message } = e as Error
      said.set(nodeName(node), message)
      logger.debug(`${nodeName(node)} failed to tell ${question}:`, message)
    }
    open--
    // Does nothing after resolve()
    if (Math.max(0, ...votes.values()) + open < needed) {
      const answers = [...said].map(([name, text]) => `${name}: ${text}`)
      reject(
        new Error(
          `More than half of the nodes must give the same answer to ${question}. ${answers.join(
            ', '
          )}`
        )
      )
    }
  })
  return promise.finally(() => stop.abort())
}
