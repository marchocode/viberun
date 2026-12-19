import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'

const secret = z.string().regex(/^[0-9a-f]{64}$/i)
export const settings = z.object({
  MASTER_KEY: secret,
  JWT_SECRET: secret,
  ADMIN_PASSWORD: z.string().min(12).max(512),
  DB_PATH: z.string().min(1).default('data/control.sqlite'),
  DOMAIN: z.hostname().max(189).optional(),
  WORKSPACES_DIR: z.string().min(1).default('/workspaces'),
  DOCKER_HOST_MODE: z.enum(['0','1']).default('0'),
  PORT: z.coerce.number().int().positive().max(65535).default(8080)
}).refine(c => c.MASTER_KEY.toLowerCase() !== c.JWT_SECRET.toLowerCase())

export function vault(hex: string) {
  const key = Buffer.from(secret.parse(hex), 'hex')
  return {
    seal(id: string, value: string) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(id))
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
    },
    open(id: string, value: string) {
      const bytes = Buffer.from(value, 'base64')
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      cipher.setAAD(Buffer.from(id))
      cipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString()
    }
  }
}
