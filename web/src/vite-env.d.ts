/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FDBASE_PROFILE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
