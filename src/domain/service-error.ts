/** AlFlow 服务层统一错误（status / code / 可选结构化 details）。 */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'bad_request',
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ServiceError'
  }
}
