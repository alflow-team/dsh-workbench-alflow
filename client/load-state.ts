// 首次加载的界面阶段：没拿到数据之前只能显示「加载中 / 加载失败」，不能落到「没有项目」空态。
import type { HostFailureInfo } from './api'

export type WorkbenchLoadPhase = 'loading' | 'ready' | 'failed'

export function workbenchLoadPhase(hasData: boolean, failure: HostFailureInfo | null): WorkbenchLoadPhase {
  if (hasData) return 'ready'
  return failure ? 'failed' : 'loading'
}

export interface LoadFailureCopy {
  title: string
  detail: string
  hint: string
}

export function loadFailureCopy(failure: HostFailureInfo): LoadFailureCopy {
  if (failure.kind === 'auth') {
    return {
      title: '正在重新连接本地宿主',
      detail: '宿主登录态正在刷新（HTTP 401）。任务数据没有丢失。',
      hint: '恢复后会自动刷新，无需重新登录或重启。',
    }
  }
  if (failure.kind === 'unavailable' || failure.kind === 'network' || failure.kind === 'offline') {
    return {
      title: '工作台暂时连不上本地宿主',
      detail: '任务数据仍在本地磁盘，没有丢失。',
      hint: '正在自动重试，恢复后会自动刷新。',
    }
  }
  return {
    title: '工作台加载失败',
    detail: failure.message || '读取工作台数据失败。',
    hint: failure.retryable
      ? '正在自动重试，恢复后会自动刷新。'
      : '每 5 秒自动重试，恢复后会自动刷新；任务数据仍在本地磁盘，也可立即重试。',
  }
}
