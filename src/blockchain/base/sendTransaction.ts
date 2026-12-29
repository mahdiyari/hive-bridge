import { ethers } from 'ethers'
import { config } from '@/core/config'
import { askReached, callNode } from '@/utils/rpc.utils'
import { wrappedHive } from './contract'

/** The nodes say only "execution reverted", and the error of the contract is in the data */
const nameError = (e: Error) => {
  const { cause } = e
  const error =
    ethers.isHexString(cause) && wrappedHive.getError(cause.slice(0, 10))
  throw error ? new Error(`the contract says ${error.name}`) : e
}

/**
 * Sign with the gas key and send to all the nodes, because one can accept it and never share
 * it - throws if the contract would refuse it or no node accepts it. Returns our address.
 * Only one at a time: the next one gets the same nonce until this one is in a block, so
 * Base takes only one of them
 */
export const sendTransaction = async (to: string, data: string) => {
  const { gasKey, maxFeePerGas, maxPriorityFeePerGas, network } = config.base
  const { nodes, chainId } = network
  const wallet = new ethers.Wallet(gasKey!)
  const from = wallet.address
  const ask = (question: string, method: string, params: any[]) =>
    askReached(nodes, question, async (node, signal) =>
      ethers.getNumber(
        await callNode(node, method, params, { signal }).catch(nameError)
      )
    )
  const [gas, nonce] = await Promise.all([
    // Fails if the contract would refuse it now, and that would cost gas too
    ask('the gas of a mint', 'eth_estimateGas', [{ from, to, data }]),
    ask('the nonce', 'eth_getTransactionCount', [from, 'latest']),
  ])
  const signed = await wallet.signTransaction({
    type: 2,
    chainId,
    nonce,
    to,
    data,
    // Not much more than needed, because after an upgrade Base bills the limit
    gasLimit: Math.ceil(gas * 1.2),
    maxFeePerGas,
    maxPriorityFeePerGas,
  })
  const send = (node: string) =>
    callNode(node, 'eth_sendRawTransaction', [signed]).catch(({ message }) => {
      // From an earlier try, or it got it from another node already
      if (!/already ?known/i.test(message)) {
        throw new Error(message)
      }
    })
  await Promise.any(nodes.map(send)).catch(({ errors }) => {
    // In the same sentence, because the log has one line for each reason
    const messages = new Set(errors.map((e: Error) => e.message))
    throw new Error(
      `no node accepts the transaction of ${from}: ${[...messages].join(', ')}`
    )
  })
  return from
}
