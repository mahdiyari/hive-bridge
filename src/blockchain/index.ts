import { config } from '@/core/config'
import { BaseService } from './base/BaseService'
import { hiveService } from './hive/HiveService'

const { hive, hiveGenesis, hbd, hbdGenesis } = config.base.network.contract

// Add all chain services here (except HiveService)
export const addedChainServices = {
  BASEHIVE: new BaseService(hive, 'HIVE', hiveGenesis),
  BASEHBD: new BaseService(hbd, 'HBD', hbdGenesis),
}

export const MAX_POLL_AGE = 5 * 60 * 1000

/** Every chain was read until a recent block, so we can sign */
export const isUpToDate = () =>
  hiveService.isUpToDate &&
  Object.values(addedChainServices).every(
    ({ lastPolledAt }) => Date.now() - lastPolledAt < MAX_POLL_AGE
  )
