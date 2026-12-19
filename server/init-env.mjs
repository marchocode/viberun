import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
const random = () => randomBytes(32).toString('hex')
writeFileSync('.env', `ADMIN_PASSWORD=${random()}
MASTER_KEY=${random()}
JWT_SECRET=${random()}
`, { mode:0o600, flag:'wx' })
console.log('Created server/.env')
