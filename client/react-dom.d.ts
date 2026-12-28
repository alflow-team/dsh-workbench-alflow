// 运行时由 DSH 的模块加载器提供 react-dom；仓库只装了 @types/react，这里补最小声明。
declare module 'react-dom' {
  import type { ReactNode } from 'react'
  export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: null | string): ReactNode
}
declare module 'react-dom/server' {
  import type { ReactElement } from 'react'
  export function renderToStaticMarkup(element: ReactElement): string
}
