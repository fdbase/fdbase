import { Lock } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { ExtensionConfigSchema, ExtensionConfigSchemaProperty } from "@/types";

export type SchemaFormValues = Record<string, string | number | boolean>;

export interface ConfigSchemaFormProps {
  schema?: ExtensionConfigSchema | null;
  values: SchemaFormValues;
  onChange: (key: string, value: string | number | boolean) => void;
  isEditing?: boolean;
  secretKeepPlaceholder?: string;
  idPrefix?: string;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  readOnly?: boolean;
  collapseOptional?: boolean;
}

interface NormalizedSchemaField {
  key: string;
  prop: ExtensionConfigSchemaProperty;
  label: string;
  description?: string;
  required: boolean;
  secret: boolean;
  type: "string" | "number" | "integer" | "boolean";
  enumValues?: Array<string | number | boolean>;
  format?: string;
  defaultValue?: unknown;
  minimum?: number;
  maximum?: number;
}

function isSecretProp(prop: ExtensionConfigSchemaProperty): boolean {
  return Boolean(prop["x-secret"] === true || prop.format === "password");
}

function normalizeSchemaFields(schema?: ExtensionConfigSchema | null): NormalizedSchemaField[] {
  const props = schema?.properties;
  if (!props || typeof props !== "object") return [];
  const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : []);

  const fields: NormalizedSchemaField[] = Object.entries(props).map(([key, prop]) => {
    const rawType = typeof prop.type === "string" ? prop.type.toLowerCase() : "string";
    const type: NormalizedSchemaField["type"] =
      rawType === "boolean" || rawType === "number" || rawType === "integer" ? rawType : "string";
    return {
      key,
      prop,
      label: (typeof prop.title === "string" && prop.title.trim()) || key,
      description: typeof prop.description === "string" ? prop.description : undefined,
      required: requiredSet.has(key),
      secret: isSecretProp(prop),
      type,
      enumValues: Array.isArray(prop.enum) && prop.enum.length > 0 ? prop.enum : undefined,
      format: typeof prop.format === "string" ? prop.format : undefined,
      defaultValue: prop.default,
      minimum: typeof prop.minimum === "number" ? prop.minimum : undefined,
      maximum: typeof prop.maximum === "number" ? prop.maximum : undefined,
    };
  });

  // Order required fields first, then secrets/strings, then optional booleans (like dry_run) last.
  return fields.sort((a, b) => {
    if (a.required !== b.required) return a.required ? -1 : 1;
    if ((a.type === "boolean") !== (b.type === "boolean")) return a.type === "boolean" ? 1 : -1;
    return 0;
  });
}

export function buildInitialSchemaValues(schema?: ExtensionConfigSchema | null): SchemaFormValues {
  const out: SchemaFormValues = {};
  for (const field of normalizeSchemaFields(schema)) {
    if (field.defaultValue !== undefined) {
      if (field.type === "boolean") {
        out[field.key] = Boolean(field.defaultValue);
      } else if (field.type === "number" || field.type === "integer") {
        out[field.key] = Number(field.defaultValue);
      } else {
        out[field.key] = String(field.defaultValue);
      }
    }
  }
  return out;
}

export function collectSchemaConfigValues(
  schema: ExtensionConfigSchema | null | undefined,
  values: SchemaFormValues,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const fields = normalizeSchemaFields(schema);
  for (const field of fields) {
    const raw = values[field.key];
    if (raw === undefined || raw === null) continue;
    if (field.type === "boolean") {
      out[field.key] = Boolean(raw);
    } else if (field.type === "number" || field.type === "integer") {
      if (String(raw).trim() === "") continue;
      const parsed = field.type === "integer" ? parseInt(String(raw), 10) : Number(raw);
      if (Number.isFinite(parsed)) {
        out[field.key] = parsed;
      }
    } else {
      const trimmed = String(raw).trim();
      if (trimmed !== "") {
        out[field.key] = trimmed;
      }
    }
  }
  return out;
}

export function collectSchemaStringValues(
  schema: ExtensionConfigSchema | null | undefined,
  values: SchemaFormValues,
): Record<string, string> {
  const typed = collectSchemaConfigValues(schema, values);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(typed)) {
    out[key] = typeof val === "string" ? val : String(val);
  }
  return out;
}

export function ConfigSchemaForm({
  schema,
  values,
  onChange,
  isEditing = false,
  secretKeepPlaceholder,
  idPrefix = "ext-cfg",
  onKeyDown,
  readOnly = false,
  collapseOptional = true,
}: ConfigSchemaFormProps) {
  const { toneLocale, t } = useI18n();
  const tData = useDataT();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const fields = useMemo(() => normalizeSchemaFields(schema), [schema]);
  const primaryFields = useMemo(() => {
    if (!collapseOptional || fields.length <= 4) return fields;
    const req = fields.filter((f) => f.required);
    if (req.length === 0) return fields.slice(0, 4);
    const extras = fields
      .filter((f) => !f.required && f.type !== "boolean")
      .slice(0, Math.max(1, 4 - req.length));
    const picked = new Set([...req, ...extras].map((f) => f.key));
    return fields.filter((f) => picked.has(f.key));
  }, [collapseOptional, fields]);

  const advancedFields = useMemo(() => {
    const primarySet = new Set(primaryFields.map((f) => f.key));
    return fields.filter((f) => !primarySet.has(f.key));
  }, [fields, primaryFields]);

  if (fields.length === 0) {
    return (
      <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
        {tData("ext.center.schemaNoFields")}
      </p>
    );
  }

  const renderField = (field: NormalizedSchemaField) => {
    const controlId = `${idPrefix}-${field.key}`;
    const rawVal = values[field.key];

    if (field.type === "boolean") {
      const checked =
        typeof rawVal === "boolean"
          ? rawVal
          : typeof field.defaultValue === "boolean"
            ? field.defaultValue
            : false;
      return (
        <div key={field.key} className="min-w-0">
          <ToneSwitch
            checked={checked}
            disabled={readOnly}
            onCheckedChange={(next) => onChange(field.key, next)}
            label={field.label}
            description={field.description}
            locale={toneLocale}
          />
        </div>
      );
    }

    if (field.enumValues && field.enumValues.length > 0) {
      const options: ToneSelectOption[] = field.enumValues.map((v) => ({
        value: String(v),
        label: String(v),
      }));
      const selected =
        rawVal !== undefined && String(rawVal) !== ""
          ? String(rawVal)
          : field.defaultValue !== undefined
            ? String(field.defaultValue)
            : String(field.enumValues[0]);
      return (
        <ToneField
          key={field.key}
          controlId={controlId}
          label={field.label}
          required={field.required && !isEditing}
          optionalLabel={!field.required ? t("common.optional") : undefined}
          description={field.description}
        >
          <ToneSelect
            id={controlId}
            size="sm"
            disabled={readOnly}
            value={selected}
            onValueChange={(val) => onChange(field.key, val)}
            options={options}
            aria-label={field.label}
          />
        </ToneField>
      );
    }

    if (field.type === "number" || field.type === "integer") {
      const displayVal =
        rawVal !== undefined
          ? String(rawVal)
          : field.defaultValue !== undefined
            ? String(field.defaultValue)
            : "";
      return (
        <ToneField
          key={field.key}
          controlId={controlId}
          label={field.label}
          required={field.required && !isEditing}
          optionalLabel={!field.required ? t("common.optional") : undefined}
          description={field.description}
        >
          <ToneInput
            id={controlId}
            size="sm"
            type="number"
            disabled={readOnly}
            min={field.minimum}
            max={field.maximum}
            step={field.type === "integer" ? 1 : "any"}
            value={displayVal}
            onChange={(e) => onChange(field.key, e.target.value)}
            onKeyDown={onKeyDown}
            className="font-sans tone-tabular"
          />
        </ToneField>
      );
    }

    const displayStr =
      rawVal !== undefined
        ? String(rawVal)
        : !field.secret && field.defaultValue !== undefined
          ? String(field.defaultValue)
          : "";
    const placeholder =
      field.secret && isEditing
        ? secretKeepPlaceholder
        : typeof field.defaultValue === "string" && field.defaultValue
          ? field.defaultValue
          : field.format === "uri"
            ? "https://..."
            : undefined;

    return (
      <ToneField
        key={field.key}
        controlId={controlId}
        label={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{field.label}</span>
            {field.secret && (
              <ToneBadge tone="neutral" className="inline-flex items-center gap-1">
                <Lock className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {tData("ext.center.schemaSecretBadge")}
              </ToneBadge>
            )}
          </span>
        }
        required={field.required && !isEditing}
        optionalLabel={!field.required ? t("common.optional") : undefined}
        description={field.description}
      >
        <ToneInput
          id={controlId}
          size="sm"
          type={field.secret ? "password" : field.format === "uri" ? "url" : "text"}
          togglePassword={field.secret}
          autoComplete={field.secret ? "off" : undefined}
          disabled={readOnly}
          value={displayStr}
          onChange={(e) => onChange(field.key, e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          className="font-mono"
        />
      </ToneField>
    );
  };

  return (
    <div className="min-w-0 max-w-full space-y-3.5">
      <div className="min-w-0 space-y-3.5">{primaryFields.map(renderField)}</div>

      {advancedFields.length > 0 && (
        <ToneCollapsible
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          trigger={
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {tData("ext.center.schemaAdvancedToggle", { count: advancedFields.length })}
            </span>
          }
        >
          <div className="min-w-0 space-y-3.5 pt-2">{advancedFields.map(renderField)}</div>
        </ToneCollapsible>
      )}
    </div>
  );
}
