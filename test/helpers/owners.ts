// #142 测试夹具：建票即 owner。原来用 service.setMainSession / claimMain 建立归属的用例，
// 现在显式建一张该会话拥有的票（或 bindSession 绑定）来获得票级 / 项目级写权限。
import type { WorkbenchService } from '../../src/domain/service'

/** 在项目里为会话建一张它拥有的票（替代已删除的 setMainSession 夹具）。 */
export async function seedOwnerTicket(
  service: WorkbenchService,
  projectId: string,
  sessionId: string,
  title = '测试夹具：owner 种子票',
) {
  return service.createTicket({ projectId, title, creatorSessionId: sessionId })
}
