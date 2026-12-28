import type { WorkbenchService } from '../domain/service'

/** 生产服务同时提供 read/snapshot；轻量测试替身可只实现 read。 */
export type ReadableWorkbenchService = Pick<WorkbenchService, 'read'>
  & Partial<Pick<WorkbenchService, 'snapshot'>>

export function readServiceSnapshot(service: ReadableWorkbenchService) {
  return typeof service.snapshot === 'function' ? service.snapshot() : service.read()
}
