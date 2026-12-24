import { useMemo, useState } from "react";

import type { OntologyActionTypeDef, OntologyObjectTypeDef } from "@/api/ontology";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { useI18n } from "@/lib/i18n";

import {
  buildCliCommandsSnippet,
  buildMcpJsonSnippet,
  buildOsdkSnippet,
  type OsdkLang,
} from "./ontology-helpers";

export interface OntologySdkMcpTabProps {
  spaceSlug: string;
  namespace: string;
  selectedObject?: OntologyObjectTypeDef;
  selectedAction?: OntologyActionTypeDef;
}

export function OntologySdkMcpTab({
  spaceSlug,
  namespace,
  selectedObject,
  selectedAction,
}: OntologySdkMcpTabProps) {
  const { toneLocale, t } = useI18n();
  const [lang, setLang] = useState<OsdkLang>("ts");

  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://your-fdbase-host";

  const mcpSnippet = useMemo(
    () => buildMcpJsonSnippet({ origin, spaceSlug, namespace }),
    [namespace, origin, spaceSlug],
  );

  const cliSnippet = useMemo(
    () => buildCliCommandsSnippet({ spaceSlug, namespace }),
    [namespace, spaceSlug],
  );

  const osdkSnippet = useMemo(
    () =>
      buildOsdkSnippet(lang, {
        spaceSlug,
        namespace,
        objectType: selectedObject,
        actionType: selectedAction,
      }),
    [lang, namespace, selectedAction, selectedObject, spaceSlug],
  );

  const langOptions = useMemo<ReadonlyArray<ToneSegmentedOption<OsdkLang>>>(
    () => [
      { value: "ts", label: t("ontology.dev.langTs") },
      { value: "python", label: t("ontology.dev.langPy") },
      { value: "go", label: t("ontology.dev.langGo") },
    ],
    [t],
  );

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h2 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
          {t("ontology.dev.title")}
        </h2>
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
          {t("ontology.dev.subtitle")}
        </p>
      </div>

      <section className="space-y-2">
        <h3 className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
          {t("ontology.dev.mcpTitle")}
        </h3>
        <ToneCodeBlock
          title="mcp.json"
          language="json"
          code={mcpSnippet}
          locale={toneLocale}
          copyable
        />
      </section>

      <section className="space-y-2">
        <h3 className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
          {t("ontology.dev.cliTitle")}
        </h3>
        <ToneCodeBlock
          title="fdbase ontology"
          language="bash"
          code={cliSnippet}
          locale={toneLocale}
          copyable
        />
      </section>

      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
            {t("ontology.dev.osdkTitle")}
          </h3>
          <ToneSegmentedControl
            variant="floating"
            size="sm"
            options={langOptions}
            value={lang}
            onChange={setLang}
            locale={toneLocale}
          />
        </div>
        <ToneCodeBlock
          title={lang === "python" ? "client.py" : lang === "go" ? "main.go" : "client.ts"}
          language={lang === "python" ? "python" : lang === "go" ? "go" : "ts"}
          code={osdkSnippet}
          locale={toneLocale}
          copyable
        />
      </section>
    </div>
  );
}
