import { rename, rm } from 'node:fs/promises'

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const DEFAULT_MAX_ATTEMPTS = 8

export interface RenameWithRetryOptions {
  /** 测试可注入失败；生产默认使用 node:fs/promises.rename。 */
  renameFile?: (source: string, target: string) => Promise<void>
  /** 测试可注入无等待计时器。 */
  wait?: (milliseconds: number) => Promise<void>
  maxAttempts?: number
}

/**
 * Windows 上 Defender、搜索索引器或其他进程会短暂持有刚写过文件的句柄，
 * atomic rename 因此偶发 EPERM/EACCES/EBUSY。短暂退避后重试，避免一次
 * 系统扫描就造成数据写入失败或更新中断。
 */
export async function renameWithRetry(
  temporary: string,
  destination: string,
  options: RenameWithRetryOptions = {},
): Promise<void> {
  const renameFile = options.renameFile ?? rename
  const wait = options.wait ?? ((milliseconds: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds)
  }))
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await renameFile(temporary, destination)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable = RETRYABLE_RENAME_CODES.has(code ?? '')
      if (!retryable || attempt + 1 >= maxAttempts) {
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
      await wait(25 * (attempt + 1))
    }
  }
}
