/**
 * FileTypeIcon — ZCode / Material-aligned semantic file-type SVG icon component.
 * Renders crisp 24x24 colored SVG glyphs via native NSH `<Image>` (no `tint-*`
 * so semantic language/format colors stay accurate on both Dark and Light surfaces).
 */
import { Image, type ImageAsset, type JSX, type ViewStyle } from "nsh";
import archiveSvg from "../../assets/icons/files/archive.svg";
import configSvg from "../../assets/icons/files/config.svg";
import fileSvg from "../../assets/icons/files/file.svg";
import folderSvg from "../../assets/icons/files/folder.svg";
import goSvg from "../../assets/icons/files/go.svg";
import imageSvg from "../../assets/icons/files/image.svg";
import javascriptSvg from "../../assets/icons/files/javascript.svg";
import jsonSvg from "../../assets/icons/files/json.svg";
import markdownSvg from "../../assets/icons/files/markdown.svg";
import pdfSvg from "../../assets/icons/files/pdf.svg";
import pythonSvg from "../../assets/icons/files/python.svg";
import rustSvg from "../../assets/icons/files/rust.svg";
import shellSvg from "../../assets/icons/files/shell.svg";
import sqlSvg from "../../assets/icons/files/sql.svg";
import tableSvg from "../../assets/icons/files/table.svg";
import typescriptSvg from "../../assets/icons/files/typescript.svg";
import webSvg from "../../assets/icons/files/web.svg";

export type FileIconKind =
  | "folder"
  | "typescript"
  | "javascript"
  | "rust"
  | "python"
  | "go"
  | "json"
  | "config"
  | "markdown"
  | "web"
  | "shell"
  | "sql"
  | "table"
  | "image"
  | "pdf"
  | "archive"
  | "file";

export const FILE_ICON_ASSETS: Record<FileIconKind, ImageAsset> = {
  folder: folderSvg,
  typescript: typescriptSvg,
  javascript: javascriptSvg,
  rust: rustSvg,
  python: pythonSvg,
  go: goSvg,
  json: jsonSvg,
  config: configSvg,
  markdown: markdownSvg,
  web: webSvg,
  shell: shellSvg,
  sql: sqlSvg,
  table: tableSvg,
  image: imageSvg,
  pdf: pdfSvg,
  archive: archiveSvg,
  file: fileSvg,
};

const EXACT_BASENAME_MAP: Record<string, FileIconKind> = {
  makefile: "shell",
  gnumakefile: "shell",
  dockerfile: "shell",
  containerfile: "shell",
  justfile: "shell",
  procfile: "shell",
  ".bashrc": "shell",
  ".zshrc": "shell",
  ".profile": "shell",
  ".env": "config",
  ".env.local": "config",
  ".env.example": "config",
  ".env.production": "config",
  ".env.development": "config",
  ".gitignore": "config",
  ".gitattributes": "config",
  ".editorconfig": "config",
  ".npmrc": "config",
  ".prettierrc": "config",
  ".eslintrc": "config",
  "cargo.lock": "config",
  "go.mod": "go",
  "go.sum": "go",
};

const EXTENSION_MAP: Record<string, FileIconKind> = {
  // TypeScript
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  // JavaScript
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  // Rust
  rs: "rust",
  // Python
  py: "python",
  pyi: "python",
  pyw: "python",
  ipynb: "python",
  // Go
  go: "go",
  // JSON
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  // Config
  toml: "config",
  yaml: "config",
  yml: "config",
  env: "config",
  ini: "config",
  conf: "config",
  cfg: "config",
  properties: "config",
  lock: "config",
  // Markdown
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  // Web
  html: "web",
  htm: "web",
  css: "web",
  scss: "web",
  sass: "web",
  less: "web",
  vue: "web",
  svelte: "web",
  astro: "web",
  xml: "web",
  // Shell
  sh: "shell",
  zsh: "shell",
  bash: "shell",
  fish: "shell",
  ps1: "shell",
  bat: "shell",
  cmd: "shell",
  // SQL
  sql: "sql",
  psql: "sql",
  sqlite: "sql",
  db: "sql",
  // Table / Spreadsheet
  csv: "table",
  tsv: "table",
  xlsx: "table",
  xls: "table",
  ods: "table",
  parquet: "table",
  // Image
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  svg: "image",
  ico: "image",
  bmp: "image",
  avif: "image",
  heic: "image",
  // PDF
  pdf: "pdf",
  // Archive
  zip: "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  bz2: "archive",
  xz: "archive",
  "7z": "archive",
  rar: "archive",
  zst: "archive",
};

/** Resolves a filename or path (plus optional `isDir` flag) to a semantic `FileIconKind`. */
export function resolveFileIconKind(nameOrPath: string, isDir?: boolean): FileIconKind {
  if (isDir) return "folder";
  const cleaned = (nameOrPath || "").trim().replace(/\\/g, "/");
  if (!cleaned) return "file";
  if (cleaned.endsWith("/")) return "folder";

  const base = (cleaned.split("/").pop() ?? "").toLowerCase();
  if (!base) return "file";

  const exact = EXACT_BASENAME_MAP[base];
  if (exact) return exact;

  if (base.startsWith("dockerfile.") || base.startsWith("makefile.")) {
    return "shell";
  }
  if (base.startsWith(".env.")) {
    return "config";
  }

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    const mapped = EXTENSION_MAP[ext];
    if (mapped) return mapped;
  }

  return "file";
}

export interface FileTypeIconProps {
  name: string;
  isDir?: boolean;
  size?: number;
  class?: string;
  style?: ViewStyle;
}

export function FileTypeIcon(props: FileTypeIconProps): JSX.Element {
  const size = () => props.size ?? 16;
  const kind = () => resolveFileIconKind(props.name, props.isDir);

  return (
    <Image
      src={FILE_ICON_ASSETS[kind()]}
      style={{ ...(props.style ?? {}), width: size(), height: size() }}
      class={`object-contain shrink-0 ${props.class ?? ""}`}
    />
  );
}
