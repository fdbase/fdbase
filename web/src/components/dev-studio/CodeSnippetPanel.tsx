import { Code2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";

export type SnippetLang = "curl" | "typescript" | "python" | "go" | "mcp";

export interface CodeSnippetPanelProps {
  method?: string;
  path?: string;
  body?: unknown;
  tokenPlaceholder?: string;
  mcpToolName?: string;
  mcpToolArgs?: Record<string, unknown>;
  defaultLang?: SnippetLang;
  title?: string;
}

export function CodeSnippetPanel({
  method = "GET",
  path = "/api/v1/spaces",
  body,
  tokenPlaceholder = "fdb_your_personal_access_token",
  mcpToolName = "list_spaces",
  mcpToolArgs = {},
  defaultLang = "curl",
  title,
}: CodeSnippetPanelProps) {
  const { toneLocale } = useI18n();
  const isZh = toneLocale === "zh";
  const [lang, setLang] = useState<SnippetLang>(defaultLang);

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://fdbase.example.com";
  const fullUrl = `${origin}${path.startsWith("/") ? path : `/${path}`}`;
  const upperMethod = method.toUpperCase();
  const hasBody = upperMethod !== "GET" && upperMethod !== "HEAD" && body !== undefined;
  const serializedBody = hasBody
    ? typeof body === "string"
      ? body
      : JSON.stringify(body, null, 2)
    : "";

  const code = useMemo(() => {
    switch (lang) {
      case "curl": {
        const lines = [
          `curl -X ${upperMethod} "${fullUrl}" \\`,
          `  -H "Authorization: Bearer ${tokenPlaceholder}"`,
        ];
        if (hasBody) {
          lines[lines.length - 1] += " \\";
          lines.push(`  -H "Content-Type: application/json" \\`);
          lines.push(`  -d '${serializedBody.replace(/'/g, "'\\''")}'`);
        }
        return lines.join("\n");
      }
      case "typescript": {
        return `const res = await fetch("${fullUrl}", {
  method: "${upperMethod}",
  headers: {
    "Authorization": "Bearer ${tokenPlaceholder}",${hasBody ? '\n    "Content-Type": "application/json",' : ""}
  },${hasBody ? `\n  body: JSON.stringify(${serializedBody}),` : ""}
});
if (!res.ok) throw new Error(\`HTTP \${res.status}: \${await res.text()}\`);
const data = await res.json();
console.log(data);`;
      }
      case "python": {
        return `import requests

resp = requests.request(
    "${upperMethod}",
    "${fullUrl}",
    headers={"Authorization": "Bearer ${tokenPlaceholder}"},${
      hasBody ? `\n    json=${serializedBody},` : ""
    }
    timeout=15,
)
resp.raise_for_status()
print(resp.json())`;
      }
      case "go": {
        return `req, _ := http.NewRequest("${upperMethod}", "${fullUrl}", ${
          hasBody ? `strings.NewReader(\`${serializedBody}\`)` : "nil"
        })
req.Header.Set("Authorization", "Bearer ${tokenPlaceholder}")${
          hasBody ? '\nreq.Header.Set("Content-Type", "application/json")' : ""
        }
resp, err := http.DefaultClient.Do(req)
if err != nil {
    panic(err)
}
defer resp.Body.Close()`;
      }
      case "mcp": {
        const payload = JSON.stringify(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: mcpToolName, arguments: mcpToolArgs },
          },
          null,
          2,
        );
        return `curl -X POST "${origin}/api/v1/mcp" \\
  -H "Authorization: Bearer ${tokenPlaceholder}" \\
  -H "Content-Type: application/json" \\
  -d '${payload}'`;
      }
    }
  }, [
    lang,
    upperMethod,
    fullUrl,
    tokenPlaceholder,
    hasBody,
    serializedBody,
    mcpToolName,
    mcpToolArgs,
    origin,
  ]);

  const langs: Array<{ id: SnippetLang; label: string }> = [
    { id: "curl", label: "cURL" },
    { id: "typescript", label: "TypeScript" },
    { id: "python", label: "Python" },
    { id: "go", label: "Go" },
    { id: "mcp", label: "MCP" },
  ];

  return (
    <div className="rounded-xl border border-border bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Code2 className="h-3.5 w-3.5 text-primary" strokeWidth={TONE_ICON_STROKE} />
          <span>{title || (isZh ? "SDK / API 调用代码片段" : "SDK / API Code Snippets")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {langs.map((item) => (
            <ToneButton
              key={item.id}
              size="sm"
              variant={lang === item.id ? "primary" : "ghost"}
              onClick={() => setLang(item.id)}
            >
              {item.label}
            </ToneButton>
          ))}
          <ToneCopyButton value={code} />
        </div>
      </div>
      <pre className="max-h-56 overflow-auto rounded-lg border border-border/80 bg-background p-3 font-mono text-xs leading-relaxed text-foreground">
        {code}
      </pre>
    </div>
  );
}
