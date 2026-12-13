/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
declare const __APP_GIT_SHA__: string;
declare const __BUILD_TIME__: string;

interface ImportMetaEnv {
  /** 开发期覆盖许可证后端地址（.env.development.local 指向 wrangler dev）。 */
  readonly VITE_LICENSE_API_BASE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
