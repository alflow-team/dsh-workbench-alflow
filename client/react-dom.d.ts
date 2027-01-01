// 运行时由 DSH 的模块加载器提供 react-dom；仓库只装了 @types/react，这里补最小声明。
declare module 'react-dom' {
  import type { ReactNode } from 'react'
  export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: null | string): ReactNode
}
declare module 'react-dom/server' {
  import type { ReactElement } from 'react'
  export function renderToStaticMarkup(element: ReactElement): string
}
// #164 QA B1 浏览器回归 harness（test/ticket-ref-focus.harness.tsx）挂真实组件用。
declare module 'react-dom/client' {
  import type { ReactNode } from 'react'
  export interface Root {
    render(children: ReactNode): void
    unmount(): void
  }
  export function createRoot(container: Element | DocumentFragment): Root
}
