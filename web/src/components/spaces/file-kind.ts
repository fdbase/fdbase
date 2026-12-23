export type FileIconKind =
  | "pdf"
  | "word"
  | "markdown"
  | "spreadsheet"
  | "fdb-table"
  | "presentation"
  | "code"
  | "data-config"
  | "shell"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "sqpkg"
  | "unknown";

export type FolderIconVariant = "closed" | "open" | "empty" | "git" | "cloud" | "pinned" | "shared";

export type FileIconStatus =
  | "pending"
  | "queued"
  | "parsing"
  | "indexed"
  | "partial"
  | "failed"
  | "locked"
  | "cloud-uncached";

export interface ResolvedFileKind {
  kind: FileIconKind;
  badgeLabel: string;
  accentVar: string;
  ext: string;
  isSpecialDoc?: boolean;
  subVariant?: "sql" | "code-purple";
}

const SPECIAL_AI_DOCS = new Set(["memory.md", "skill.md"]);

const SHELL_EXACT_NAMES = new Set([
  "dockerfile",
  "makefile",
  "gnumakefile",
  "vagrantfile",
  "procfile",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".bash_profile",
  ".zprofile",
]);

const LOCK_EXACT_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "go.sum",
  "poetry.lock",
  "composer.lock",
]);

const CODE_BADGE_MAP: Record<string, string> = {
  ts: "TS",
  mts: "TS",
  cts: "TS",
  tsx: "TSX",
  js: "JS",
  mjs: "JS",
  cjs: "JS",
  jsx: "JSX",
  go: "GO",
  py: "PY",
  rs: "RS",
  html: "HTM",
  htm: "HTM",
  css: "CSS",
  scss: "CSS",
  sass: "CSS",
  less: "CSS",
  wxss: "CSS",
  vue: "VUE",
  svelte: "SVL",
  astro: "AST",
  java: "JAV",
  kt: "KT",
  kts: "KT",
  swift: "SWF",
  c: "C",
  cpp: "CPP",
  cc: "CPP",
  h: "H",
  hpp: "HPP",
  rb: "RB",
  php: "PHP",
  dart: "DRT",
  lua: "LUA",
  ets: "ETS",
};

const PURPLE_CODE_EXTS = new Set(["css", "scss", "sass", "less", "wxss", "py", "rs"]);

function resolveKindDefaults(kind: FileIconKind): ResolvedFileKind {
  switch (kind) {
    case "pdf":
      return { kind: "pdf", badgeLabel: "PDF", accentVar: "var(--tone-danger)", ext: "pdf" };
    case "word":
      return { kind: "word", badgeLabel: "DOC", accentVar: "var(--tone-info)", ext: "docx" };
    case "markdown":
      return {
        kind: "markdown",
        badgeLabel: "MD",
        accentVar: "var(--tone-ink-secondary)",
        ext: "md",
      };
    case "spreadsheet":
      return {
        kind: "spreadsheet",
        badgeLabel: "XLS",
        accentVar: "var(--tone-success)",
        ext: "xlsx",
      };
    case "fdb-table":
      return {
        kind: "fdb-table",
        badgeLabel: "BASE",
        accentVar: "var(--tone-accent)",
        ext: "fdbtable",
      };
    case "presentation":
      return {
        kind: "presentation",
        badgeLabel: "PPT",
        accentVar: "var(--fdb-file-ppt)",
        ext: "pptx",
      };
    case "code":
      return { kind: "code", badgeLabel: "CODE", accentVar: "var(--tone-info-ink)", ext: "code" };
    case "data-config":
      return {
        kind: "data-config",
        badgeLabel: "CFG",
        accentVar: "var(--tone-warning-ink)",
        ext: "json",
      };
    case "shell":
      return { kind: "shell", badgeLabel: "SH", accentVar: "var(--tone-ink)", ext: "sh" };
    case "image":
      return { kind: "image", badgeLabel: "IMG", accentVar: "var(--tone-success-ink)", ext: "png" };
    case "audio":
      return { kind: "audio", badgeLabel: "AUD", accentVar: "var(--tone-ai)", ext: "mp3" };
    case "video":
      return {
        kind: "video",
        badgeLabel: "MP4",
        accentVar: "var(--fdb-file-video)",
        ext: "mp4",
      };
    case "archive":
      return {
        kind: "archive",
        badgeLabel: "ZIP",
        accentVar: "var(--tone-warning-ink)",
        ext: "zip",
      };
    case "sqpkg":
      return { kind: "sqpkg", badgeLabel: "SQP", accentVar: "var(--tone-accent)", ext: "sqpkg" };
    default:
      return { kind: "unknown", badgeLabel: "", accentVar: "var(--tone-ink-faint)", ext: "" };
  }
}

export function resolveFileKind(
  nameOrPath = "",
  mimeType = "",
  explicitKind?: FileIconKind,
): ResolvedFileKind {
  if (explicitKind) {
    return resolveKindDefaults(explicitKind);
  }

  const trimmed = nameOrPath.trim();
  const base = (trimmed.split(/[\\/]/).pop() ?? trimmed).toLowerCase();
  const mime = mimeType.trim().toLowerCase();

  // 1. Double-extension high-priority assets (.sqpkg.zip, .tar.gz, etc.)
  if (base.endsWith(".sqpkg.zip") || base.endsWith(".sqpkg")) {
    return {
      kind: "sqpkg",
      badgeLabel: "SQP",
      accentVar: "var(--tone-accent)",
      ext: base.endsWith(".sqpkg.zip") ? "sqpkg.zip" : "sqpkg",
    };
  }

  if (
    base.endsWith(".tar.gz") ||
    base.endsWith(".tar.bz2") ||
    base.endsWith(".tar.xz") ||
    base.endsWith(".tar.zst")
  ) {
    return {
      kind: "archive",
      badgeLabel: "TAR",
      accentVar: "var(--tone-warning-ink)",
      ext: "tar.gz",
    };
  }

  // 2. Special FDBase agent/knowledge markdown docs
  if (SPECIAL_AI_DOCS.has(base)) {
    return {
      kind: "markdown",
      badgeLabel: "MD",
      accentVar: "var(--tone-ai)",
      ext: "md",
      isSpecialDoc: true,
    };
  }

  // 3. Special shell / build / environment filenames without standard extensions
  if (
    SHELL_EXACT_NAMES.has(base) ||
    base.startsWith("dockerfile.") ||
    base === ".env" ||
    base.startsWith(".env.")
  ) {
    return {
      kind: "shell",
      badgeLabel: base.startsWith(".env") || base.startsWith("dockerfile") ? "CFG" : "SH",
      accentVar: "var(--tone-ink)",
      ext: base.replace(/^\./, ""),
    };
  }

  if (LOCK_EXACT_NAMES.has(base) || base.endsWith(".lock")) {
    return {
      kind: "data-config",
      badgeLabel: "LCK",
      accentVar: "var(--tone-warning-ink)",
      ext: "lock",
    };
  }

  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx > 0 ? base.slice(dotIdx + 1) : "";

  // 4. Extension matching across all 12+ file categories
  switch (ext) {
    case "pdf":
      return { kind: "pdf", badgeLabel: "PDF", accentVar: "var(--tone-danger)", ext };

    case "docx":
    case "doc":
    case "rtf":
    case "pages":
    case "odt":
      return { kind: "word", badgeLabel: "DOC", accentVar: "var(--tone-info)", ext };

    case "md":
    case "mdx":
    case "markdown":
      return { kind: "markdown", badgeLabel: "MD", accentVar: "var(--tone-ink-secondary)", ext };

    case "txt":
    case "rst":
    case "log":
      return {
        kind: "markdown",
        badgeLabel: ext === "log" ? "LOG" : "TXT",
        accentVar: "var(--tone-ink-secondary)",
        ext,
      };

    case "xlsx":
    case "xlsm":
    case "xls":
    case "ods":
    case "numbers":
      return { kind: "spreadsheet", badgeLabel: "XLS", accentVar: "var(--tone-success)", ext };

    case "csv":
    case "tsv":
      return {
        kind: "spreadsheet",
        badgeLabel: ext.toUpperCase(),
        accentVar: "var(--tone-success)",
        ext,
      };

    case "fdbtable":
      return { kind: "fdb-table", badgeLabel: "BASE", accentVar: "var(--tone-accent)", ext };

    case "pptx":
    case "ppt":
    case "key":
    case "odp":
      return { kind: "presentation", badgeLabel: "PPT", accentVar: "var(--fdb-file-ppt)", ext };

    case "json":
    case "jsonc":
    case "json5":
      return {
        kind: "data-config",
        badgeLabel: "JSON",
        accentVar: "var(--tone-warning-ink)",
        ext,
      };

    case "yaml":
    case "yml":
      return {
        kind: "data-config",
        badgeLabel: "YML",
        accentVar: "var(--tone-warning-ink)",
        ext,
      };

    case "toml":
    case "ini":
    case "conf":
    case "cfg":
    case "xml":
    case "graphql":
    case "gql":
    case "prisma":
      return {
        kind: "data-config",
        badgeLabel: ext === "xml" ? "XML" : ext === "toml" ? "TML" : "CFG",
        accentVar: "var(--tone-warning-ink)",
        ext,
      };

    case "sql":
    case "db":
    case "sqlite":
      return {
        kind: "data-config",
        badgeLabel: "SQL",
        accentVar: "var(--tone-warning-ink)",
        ext,
        subVariant: "sql",
      };

    case "sh":
    case "bash":
    case "zsh":
    case "fish":
    case "ps1":
    case "bat":
    case "cmd":
      return { kind: "shell", badgeLabel: "SH", accentVar: "var(--tone-ink)", ext };

    case "png":
    case "jpg":
    case "jpeg":
    case "webp":
    case "gif":
    case "svg":
    case "heic":
    case "heif":
    case "avif":
    case "ico":
    case "bmp":
      return {
        kind: "image",
        badgeLabel: ext === "svg" ? "SVG" : "IMG",
        accentVar: "var(--tone-success-ink)",
        ext,
      };

    case "mp3":
    case "wav":
    case "m4a":
    case "ogg":
    case "flac":
    case "aac":
    case "opus":
      return {
        kind: "audio",
        badgeLabel: ext === "wav" ? "WAV" : "MP3",
        accentVar: "var(--tone-ai)",
        ext,
      };

    case "mp4":
    case "mov":
    case "webm":
    case "mkv":
    case "avi":
    case "m4v":
      return {
        kind: "video",
        badgeLabel: ext === "mov" ? "MOV" : "MP4",
        accentVar: "var(--fdb-file-video)",
        ext,
      };

    case "zip":
    case "tar":
    case "gz":
    case "tgz":
    case "7z":
    case "rar":
    case "dmg":
    case "bz2":
    case "xz":
    case "iso":
      return {
        kind: "archive",
        badgeLabel: ext === "tar" || ext === "tgz" ? "TAR" : ext === "7z" ? "7Z" : "ZIP",
        accentVar: "var(--tone-warning-ink)",
        ext,
      };

    default:
      if (ext && CODE_BADGE_MAP[ext]) {
        const isPurple = PURPLE_CODE_EXTS.has(ext);
        return {
          kind: "code",
          badgeLabel: CODE_BADGE_MAP[ext],
          accentVar: isPurple ? "var(--tone-ai-ink)" : "var(--tone-info-ink)",
          ext,
          subVariant: isPurple ? "code-purple" : undefined,
        };
      }
      break;
  }

  // 5. MIME type fallback when filename has no recognized extension
  if (mime) {
    if (mime === "application/pdf") return resolveKindDefaults("pdf");
    if (mime.includes("wordprocessingml") || mime.includes("msword") || mime.includes("rtf")) {
      return resolveKindDefaults("word");
    }
    if (mime.includes("spreadsheetml") || mime.includes("ms-excel") || mime === "text/csv") {
      return resolveKindDefaults("spreadsheet");
    }
    if (mime.includes("presentationml") || mime.includes("ms-powerpoint")) {
      return resolveKindDefaults("presentation");
    }
    if (mime.startsWith("image/")) return resolveKindDefaults("image");
    if (mime.startsWith("audio/")) return resolveKindDefaults("audio");
    if (mime.startsWith("video/")) return resolveKindDefaults("video");
    if (mime.includes("markdown") || mime.startsWith("text/plain")) {
      return {
        kind: "markdown",
        badgeLabel: mime.includes("markdown") ? "MD" : "TXT",
        accentVar: "var(--tone-ink-secondary)",
        ext: mime.includes("markdown") ? "md" : "txt",
      };
    }
    if (mime.includes("json") || mime.includes("yaml") || mime.includes("xml")) {
      return resolveKindDefaults("data-config");
    }
    if (
      mime.includes("javascript") ||
      mime.includes("typescript") ||
      mime.startsWith("text/html")
    ) {
      return resolveKindDefaults("code");
    }
    if (mime.includes("zip") || mime.includes("gzip") || mime.includes("tar")) {
      return resolveKindDefaults("archive");
    }
  }

  return {
    kind: "unknown",
    badgeLabel: ext && ext.length <= 3 ? ext.toUpperCase() : "",
    accentVar: "var(--tone-ink-faint)",
    ext,
  };
}
