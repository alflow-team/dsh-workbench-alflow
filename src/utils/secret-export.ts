import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

export interface SecretExportDocument {
  format: 'alflow-secrets'
  version: 1
  projectId: string
  exportedAt: number
}

export interface EncryptedSecretExport {
  format: 'alflow-secrets'
  version: 1
  kdf: { name: 'scrypt'; salt: string; n: number; r: number; p: number }
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string }
  ciphertext: string
}

function key(passphrase: string, salt: Buffer, options: { n: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase, salt, 32, {
    N: options.n,
    r: options.r,
    p: options.p,
    maxmem: 256 * 1024 * 1024,
  })
}

export function encryptSecrets(
  projectId: string,
  secrets: Record<string, string>,
  passphrase: string,
  now = Date.now(),
): string {
  if (!passphrase) throw new Error('导出 passphrase 不能为空。')
  const params = { n: 1 << 15, r: 8, p: 1 }
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const derived = key(passphrase, salt, params)
  const cipher = createCipheriv('aes-256-gcm', derived, iv)
  cipher.setAAD(Buffer.from('alflow-secrets:v1', 'utf8'))
  const document: SecretExportDocument = {
    format: 'alflow-secrets',
    version: 1,
    projectId,
    exportedAt: now,
  }
  const plaintext = Buffer.from(JSON.stringify({ ...document, secrets }), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const output: EncryptedSecretExport = {
    format: 'alflow-secrets',
    version: 1,
    kdf: { name: 'scrypt', salt: salt.toString('base64url'), ...params },
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') },
    ciphertext: ciphertext.toString('base64url'),
  }
  return `${JSON.stringify(output, null, 2)}\n`
}

export function decryptSecrets(raw: string, passphrase: string): SecretExportDocument & { secrets: Record<string, string> } {
  if (!passphrase) throw new Error('导入 passphrase 不能为空。')
  const outer = JSON.parse(raw) as Partial<EncryptedSecretExport>
  if (
    outer.format !== 'alflow-secrets' ||
    outer.version !== 1 ||
    outer.kdf?.name !== 'scrypt' ||
    outer.cipher?.name !== 'aes-256-gcm' ||
    !outer.kdf.salt ||
    !outer.cipher.iv ||
    !outer.cipher.tag ||
    !outer.ciphertext
  ) {
    throw new Error('不是受支持的 AlFlow secrets 导出文件。')
  }
  if (outer.kdf.n !== 1 << 15 || outer.kdf.r !== 8 || outer.kdf.p !== 1) {
    throw new Error('secrets 导出文件使用了不受支持的 scrypt 参数。')
  }
  const salt = Buffer.from(outer.kdf.salt, 'base64url')
  const iv = Buffer.from(outer.cipher.iv, 'base64url')
  const tag = Buffer.from(outer.cipher.tag, 'base64url')
  const ciphertext = Buffer.from(outer.ciphertext, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key(passphrase, salt, outer.kdf), iv)
  decipher.setAAD(Buffer.from('alflow-secrets:v1', 'utf8'))
  decipher.setAuthTag(tag)
  let parsed: unknown
  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    parsed = JSON.parse(plaintext)
  } catch {
    throw new Error('passphrase 不正确，或 secrets 文件已损坏。')
  }
  const value = parsed as Partial<SecretExportDocument & { secrets: Record<string, string> }>
  if (value.format !== 'alflow-secrets' || value.version !== 1 || typeof value.projectId !== 'string' || !value.secrets || typeof value.secrets !== 'object') {
    throw new Error('secrets 文件内容不合法。')
  }
  return {
    format: 'alflow-secrets',
    version: 1,
    projectId: value.projectId,
    exportedAt: Number(value.exportedAt) || 0,
    secrets: Object.fromEntries(
      Object.entries(value.secrets).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'),
    ),
  }
}
