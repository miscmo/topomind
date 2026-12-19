/// <reference types="vite/client" />

// CSS Modules
declare module '*.module.css' {
  const classes: { [key: string]: string }
  export default classes
}

// Electron preload API 类型统一在 src/types/electron-api.ts（契约真源 src/shared/ipc/contract.ts）

import 'react'
declare module 'react' {
  interface HTMLAttributes<T> extends AriaAttributes, DOMAttributes<T> {
    inert?: string | undefined;
  }
}

export {}
