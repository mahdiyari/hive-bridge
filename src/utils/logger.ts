import { config } from '../core/config'

// Function by me but colors by AI ;P
export const logger = {
  info: (...args: any[]) => {
    console.log('\x1b[34m[INFO]:\x1b[0m', ...args) // Blue
  },
  debug: (...args: any[]) => {
    if (config.general.logLevel === 'debug') {
      console.log('\x1b[36m[DEBUG]:\x1b[0m', ...args) // Cyan
    }
  },
  warning: (...args: any[]) => {
    console.log('\x1b[33m[WARNING]:\x1b[0m', ...args) // Yellow
  },
  error: (...args: any[]) => {
    console.log('\x1b[31m[ERROR]:\x1b[0m', ...args) // Red
  },
}

const warned: Set<string> = new Set()

/** For checks which run every minute */
export const warnOnce = (text: string) => {
  if (!warned.has(text)) {
    warned.add(text)
    logger.warning(text)
  }
}
