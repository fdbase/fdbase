import { useMemo } from "react";

import { ToneCodeBlock, type ToneCodeTab } from "@/components/ui/code-block";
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

  const tabs = useMemo<ReadonlyArray<ToneCodeTab>>(() => {
    const curlLines = [
      `curl -X ${upperMethod} "${fullUrl}" \\`,
      `  -H "Authorization: Bearer ${tokenPlaceholder}"`,
    ];
    if (hasBody) {
      curlLines[curlLines.length - 1] += " \\";
      curlLines.push(`  -H "Content-Type: application/json" \\`);
      curlLines.push(`  -d '${serializedBody.replace(/'/g, "'\\''")}'`);
    }
    const mcpPayload = JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: mcpToolName, arguments: mcpToolArgs },
      },
      null,
      2,
    );

    const allTabs: ToneCodeTab[] = [
      {
        id: "curl",
        label: "cURL",
        language: "bash",
        code: curlLines.join("\n"),
      },
      {
        id: "typescript",
        label: "TypeScript",
        language: "ts",
        code: `const res = await fetch("${fullUrl}", {
  method: "${upperMethod}",
  headers: {
    "Authorization": "Bearer ${tokenPlaceholder}",${hasBody ? '\n    "Content-Type": "application/json",' : ""}
  },${hasBody ? `\n  body: JSON.stringify(${serializedBody}),` : ""}
});
if (!res.ok) throw new Error(\`HTTP \${res.status}: \${await res.text()}\`);
const data = await res.json();
console.log(data);`,
      },
      {
        id: "python",
        label: "Python",
        language: "python",
        code: `import requests

resp = requests.request(
    "${upperMethod}",
    "${fullUrl}",
    headers={"Authorization": "Bearer ${tokenPlaceholder}"},${
      hasBody ? `\n    json=${serializedBody},` : ""
    }
    timeout=15,
)
resp.raise_for_status()
print(resp.json())`,
      },
      {
        id: "go",
        label: "Go",
        language: "go",
        code: `req, _ := http.NewRequest("${upperMethod}", "${fullUrl}", ${
          hasBody ? `strings.NewReader(\`${serializedBody}\`)` : "nil"
        })
req.Header.Set("Authorization", "Bearer ${tokenPlaceholder}")${
          hasBody ? '\nreq.Header.Set("Content-Type", "application/json")' : ""
        }
resp, err := http.DefaultClient.Do(req)
if err != nil {
    panic(err)
}
defer resp.Body.Close()`,
      },
      {
        id: "mcp",
        label: "MCP",
        language: "bash",
        code: `curl -X POST "${origin}/api/v1/mcp" \\
  -H "Authorization: Bearer ${tokenPlaceholder}" \\
  -H "Content-Type: application/json" \\
  -d '${mcpPayload}'`,
      },
    ];

    const defaultIdx = allTabs.findIndex((item) => item.id === defaultLang);
    if (defaultIdx > 0) {
      const [first] = allTabs.splice(defaultIdx, 1);
      allTabs.unshift(first);
    }
    return allTabs;
  }, [
    upperMethod,
    fullUrl,
    tokenPlaceholder,
    hasBody,
    serializedBody,
    mcpToolName,
    mcpToolArgs,
    origin,
    defaultLang,
  ]);

  return (
    <div className="min-w-0 max-w-full space-y-1.5">
      <div className="text-xs font-medium text-[var(--tone-ink-secondary)]">
        {title || (isZh ? "SDK / API 调用代码片段" : "SDK / API Code Snippets")}
      </div>
      <ToneCodeBlock
        tabs={tabs}
        showLineNumbers={false}
        maxHeight={240}
        locale={toneLocale}
        className="min-w-0 max-w-full"
      />
    </div>
  );
}
