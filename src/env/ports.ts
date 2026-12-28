// M13 端口分配：项目端口池 + 已占用集合 + 实时探测（01 §20.1 端口号隔离）。
import type { EnvServiceDef } from '../domain/types'

export interface PortAllocationInput {
  pool: { from: number; count: number }
  services: EnvServiceDef[]
  /** 已被其它租约占用的端口。 */
  taken: Set<number>
  isFree: (port: number) => Promise<boolean>
}

export type PortAllocation =
  | { ok: true; ports: Record<string, number> }
  | { ok: false; code: 'env_port_pool_exhausted' | 'env_port_busy'; message: string }

/**
 * 分配规则：
 * - 服务写了固定 port → 必须不在 taken 里且当前空闲，否则 env_port_busy（不悄悄换端口）；
 * - 其余从池里按顺序取第一个「不在 taken、当前空闲、本次还没分出去」的端口；
 * - 池子用完 → env_port_pool_exhausted（不降级成随机端口）。
 */
export async function allocatePorts(input: PortAllocationInput): Promise<PortAllocation> {
  const ports: Record<string, number> = {}
  const used = new Set<number>()
  const poolPorts: number[] = []
  for (let port = input.pool.from; port < input.pool.from + input.pool.count; port += 1) poolPorts.push(port)

  for (const service of input.services) {
    if (service.port === undefined) continue
    if (input.taken.has(service.port) || used.has(service.port)) {
      return { ok: false, code: 'env_port_busy', message: `服务 ${service.name} 的固定端口 ${service.port} 已被占用。` }
    }
    if (!(await input.isFree(service.port))) {
      return { ok: false, code: 'env_port_busy', message: `服务 ${service.name} 的固定端口 ${service.port} 当前被别的进程监听。` }
    }
    ports[service.name] = service.port
    used.add(service.port)
  }

  for (const service of input.services) {
    if (service.port !== undefined) continue
    let picked: number | undefined
    for (const port of poolPorts) {
      if (input.taken.has(port) || used.has(port)) continue
      if (!(await input.isFree(port))) continue
      picked = port
      break
    }
    if (picked === undefined) {
      return {
        ok: false,
        code: 'env_port_pool_exhausted',
        message: `端口池 ${input.pool.from}–${input.pool.from + input.pool.count - 1} 已用完（${input.services.length} 个服务要端口）。`,
      }
    }
    ports[service.name] = picked
    used.add(picked)
  }

  return { ok: true, ports }
}
