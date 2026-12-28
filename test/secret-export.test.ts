import { describe, expect, it } from 'vitest'
import { decryptSecrets, encryptSecrets } from '../src/utils/secret-export'

// secrets 导出 / 导入是纯本地能力（加密文件，不联网、不需要登录），开源版保留。
// 用例从同步引擎测试文件里拆出（原文件属闭源测试，导出时整文件删除）。
describe('secret-export', () => {
  it('secrets 导出使用 AES-256-GCM + scrypt，正确 passphrase 才能恢复', () => {
    const encrypted = encryptSecrets('p1', { API_KEY: 'secret-value' }, 'correct horse battery staple', 10)
    expect(encrypted).not.toContain('secret-value')
    expect(decryptSecrets(encrypted, 'correct horse battery staple')).toMatchObject({
      projectId: 'p1',
      secrets: { API_KEY: 'secret-value' },
    })
    expect(() => decryptSecrets(encrypted, 'wrong')).toThrow(/passphrase 不正确/)
  })

  it('导出的文件带格式标识与固定版本，导入时校验', () => {
    const encrypted = encryptSecrets('p2', { TOKEN: 'abc' }, 'pw', 20)
    const outer = JSON.parse(encrypted) as { format: string; version: number; kdf: { name: string; n: number } }
    expect(outer.format).toBe('alflow-secrets')
    expect(outer.version).toBe(1)
    expect(outer.kdf.name).toBe('scrypt')
    expect(outer.kdf.n).toBe(1 << 15)
    expect(decryptSecrets(encrypted, 'pw')).toMatchObject({ projectId: 'p2', exportedAt: 20, secrets: { TOKEN: 'abc' } })
  })

  it('空 passphrase 一律拒绝', () => {
    expect(() => encryptSecrets('p1', { A: 'b' }, '')).toThrow(/passphrase 不能为空/)
    const encrypted = encryptSecrets('p1', { A: 'b' }, 'pw')
    expect(() => decryptSecrets(encrypted, '')).toThrow(/passphrase 不能为空/)
  })

  it('不是导出文件 / 参数不受支持 / 内容不合法时报错而不是静默通过', () => {
    expect(() => decryptSecrets('{"format":"other"}', 'pw')).toThrow(/不是受支持的 AlFlow secrets 导出文件/)
    const encrypted = encryptSecrets('p1', { A: 'b' }, 'pw')
    const outer = JSON.parse(encrypted) as { kdf: { n: number } }
    outer.kdf.n = 1 << 14
    expect(() => decryptSecrets(JSON.stringify(outer), 'pw')).toThrow(/不受支持的 scrypt 参数/)
  })
})
