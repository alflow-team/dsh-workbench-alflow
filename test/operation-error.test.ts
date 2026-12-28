import { describe, expect, it } from 'vitest'
import { operationErrorDisposition } from '../dsh/server'
import { StoreError } from '../src/store/json-store'
import { ServiceError } from '../src/domain/service'

describe('宿主命令错误归类', () => {
  it('文件过大保留 413 / too_large，并进入问题账本而不是被当成普通校验错误', () => {
    expect(operationErrorDisposition(new StoreError('数据过大，未保存。', 413, 'too_large'))).toEqual({
      status: 413,
      code: 'too_large',
      message: '数据过大，未保存。',
      capture: true,
      source: 'plugin',
    })
    expect(operationErrorDisposition(new StoreError('无法读取数据文件。', 500))).toEqual({
      status: 500,
      code: 'store_error',
      message: '无法读取数据文件。',
      capture: true,
      source: 'plugin',
    })
  })


  it('普通业务校验不污染问题账本', () => {
    expect(operationErrorDisposition(new ServiceError(
      '项目配置了 4 条环境初始化命令，需先确认。',
      428,
      'setup_confirmation_required',
    ))).toMatchObject({
      status: 428,
      code: 'setup_confirmation_required',
      capture: false,
    })
  })
})
