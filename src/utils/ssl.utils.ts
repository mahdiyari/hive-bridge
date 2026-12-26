import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const args =
  'req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=localhost -keyout - -out -'

/** Generate a self-signed certificate - needs openssl on the system */
export const generateSelfSignedCert = async () => {
  const { stdout } = await promisify(execFile)('openssl', args.split(' '))
  // It has both blocks and Node takes the one it needs
  return { key: stdout, cert: stdout }
}
