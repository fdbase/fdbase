import { FileSearch2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import {
  apiFitout,
  arrayBufferToBase64,
  getLocalizedFitoutText,
  type ImportFitoutArchiveResponse,
} from "@/lib/api-fitout";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary } from "@/types";

import { type FitoutI18nKey, formatFitoutText } from "./fitout-i18n";
import { FitoutPlanPreview } from "./FitoutPlanPreview";

const MAX_ARCHIVE_BYTES = 11 * 1024 * 1024; // 11 MiB raw -> ~14.7 MiB base64 JSON body (within 16 MiB server cap)
const ORG_SCOPE_VALUE = "__org__";

export interface FitoutImportPanelProps {
  spaces?: SpaceSummary[];
  onApplied: (result: ImportFitoutArchiveResponse) => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function FitoutImportPanel({ spaces, onApplied }: FitoutImportPanelProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tf = (key: FitoutI18nKey, vars?: Record<string, string | number>) =>
    formatFitoutText(locale, key, vars);

  const [selectedFile, setSelectedFile] = useState<{
    id: string;
    name: string;
    size: string;
    archiveB64: string;
  } | null>(null);
  const [requireSignature, setRequireSignature] = useState(false);
  const [provisionSchema, setProvisionSchema] = useState(false);
  const [spaceScope, setSpaceScope] = useState<string>(ORG_SCOPE_VALUE);
  const [pubkeyB64, setPubkeyB64] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState<ImportFitoutArchiveResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | undefined>(undefined);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const base: ToneSelectOption[] = [
      { value: ORG_SCOPE_VALUE, label: formatFitoutText(locale, "fitout.import.spaceOrgDefault") },
    ];
    if (spaces && spaces.length > 0) {
      for (const sp of spaces) {
        base.push({ value: sp.id, label: sp.name || sp.slug });
      }
    }
    return base;
  }, [locale, spaces]);

  const dropzoneFiles = useMemo<ReadonlyArray<ToneUploadFile>>(() => {
    if (!selectedFile) return [];
    return [
      {
        id: selectedFile.id,
        name: selectedFile.name,
        size: selectedFile.size,
        progress: 100,
        status: "done",
      },
    ];
  }, [selectedFile]);

  const activeSpaceId = spaceScope === ORG_SCOPE_VALUE ? undefined : spaceScope;

  async function handleFilesSelected(files: File[]) {
    const file = files[0];
    if (!file) return;
    setErrorMsg(null);
    setErrorDetail(undefined);
    setPreview(null);
    if (file.size > MAX_ARCHIVE_BYTES) {
      setErrorMsg(tf("fitout.import.tooLarge"));
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const b64 = arrayBufferToBase64(new Uint8Array(buf));
      setSelectedFile({
        id: `${file.name}-${file.lastModified}`,
        name: file.name,
        size: formatBytes(file.size),
        archiveB64: b64,
      });
    } catch (err) {
      const presented = formatHumanError(err, t, "settings.loadFailed");
      setErrorMsg(tf("fitout.import.readFailed"));
      setErrorDetail(presented.technicalDetail);
    }
  }

  async function handleDryRun() {
    if (!selectedFile) return;
    setPreviewing(true);
    setErrorMsg(null);
    setErrorDetail(undefined);
    try {
      const res = await apiFitout.importFitoutArchive({
        archive_b64: selectedFile.archiveB64,
        pubkey_b64: pubkeyB64.trim() || undefined,
        require_signature: requireSignature,
        provision_schema: provisionSchema,
        dry_run: true,
        space_id: activeSpaceId,
      });
      setPreview(res);
    } catch (err) {
      const presented = formatHumanError(err, t, "settings.loadFailed");
      setErrorMsg(presented.message || tf("fitout.import.previewFailed"));
      setErrorDetail(presented.technicalDetail);
    } finally {
      setPreviewing(false);
    }
  }

  async function handleApply() {
    if (!selectedFile || !preview) return;
    setApplying(true);
    setErrorMsg(null);
    setErrorDetail(undefined);
    try {
      const res = await apiFitout.importFitoutArchive({
        archive_b64: selectedFile.archiveB64,
        pubkey_b64: pubkeyB64.trim() || undefined,
        require_signature: requireSignature,
        provision_schema: provisionSchema,
        dry_run: false,
        space_id: activeSpaceId,
      });
      const displayName = getLocalizedFitoutText(res.spec.name, isZh, res.spec.slug);
      toneToast.success(
        tf("fitout.import.applySuccess", {
          name: displayName,
          version: res.bundle?.version || res.spec.version,
        }),
      );
      setPreview(null);
      setSelectedFile(null);
      onApplied(res);
    } catch (err) {
      const presented = formatHumanError(err, t, "settings.saveFailed");
      setErrorMsg(presented.message || tf("fitout.import.applyFailed"));
      setErrorDetail(presented.technicalDetail);
    } finally {
      setApplying(false);
    }
  }

  return (
    <ToneSettingsSection title={tf("fitout.import.title")} hint={tf("fitout.import.hint")} bordered>
      <div className="space-y-4">
        {errorMsg && (
          <ToneAlert
            tone="destructive"
            title={tf("fitout.import.title")}
            dismissible
            onDismiss={() => {
              setErrorMsg(null);
              setErrorDetail(undefined);
            }}
            locale={toneLocale}
          >
            <div className="space-y-2">
              <p>{errorMsg}</p>
              {errorDetail && (
                <ToneL2Disclosure
                  label={t("l2.technicalDetails")}
                  copyValue={errorDetail}
                  locale={toneLocale}
                >
                  <code className="block break-all font-mono">{errorDetail}</code>
                </ToneL2Disclosure>
              )}
            </div>
          </ToneAlert>
        )}

        <ToneFileDropzone
          files={dropzoneFiles}
          accept=".fdbpkg"
          multiple={false}
          maxFiles={1}
          maxSizeBytes={MAX_ARCHIVE_BYTES}
          hint={tf("fitout.import.dropHint")}
          disabled={previewing || applying}
          locale={toneLocale}
          onFilesSelected={(files) => void handleFilesSelected(files)}
          onRemoveFile={() => {
            setSelectedFile(null);
            setPreview(null);
            setErrorMsg(null);
          }}
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <ToneSwitch
            size="sm"
            checked={requireSignature}
            onCheckedChange={(next) => {
              setRequireSignature(next);
              setPreview(null);
            }}
            label={tf("fitout.import.requireSig")}
            description={tf("fitout.import.requireSigDesc")}
            disabled={previewing || applying}
            locale={toneLocale}
          />
          <ToneSwitch
            size="sm"
            checked={provisionSchema}
            onCheckedChange={(next) => {
              setProvisionSchema(next);
              setPreview(null);
            }}
            label={tf("fitout.import.provisionSchema")}
            description={tf("fitout.import.provisionSchemaDesc")}
            disabled={previewing || applying}
            locale={toneLocale}
          />
        </div>

        {spaces && spaces.length > 0 && (
          <ToneField label={tf("fitout.import.spaceLabel")}>
            <ToneSelect
              size="sm"
              value={spaceScope}
              onValueChange={(val) => {
                setSpaceScope(val);
                setPreview(null);
              }}
              options={spaceOptions}
              disabled={previewing || applying}
            />
          </ToneField>
        )}

        <ToneL2Disclosure label={tf("fitout.import.advancedOptions")} locale={toneLocale}>
          <ToneField label={tf("fitout.import.pubkeyLabel")}>
            <ToneInput
              size="sm"
              value={pubkeyB64}
              onChange={(e) => {
                setPubkeyB64(e.target.value);
                setPreview(null);
              }}
              placeholder={tf("fitout.import.pubkeyPlaceholder")}
              disabled={previewing || applying}
            />
          </ToneField>
        </ToneL2Disclosure>

        {!preview && (
          <div className="flex justify-end">
            <ToneButton
              variant="primary"
              size="sm"
              loading={previewing}
              disabled={!selectedFile || applying}
              onClick={() => void handleDryRun()}
            >
              <FileSearch2
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {tf("fitout.import.dryRunBtn")}
            </ToneButton>
          </div>
        )}

        {preview && (
          <FitoutPlanPreview
            preview={preview}
            applying={applying}
            onApply={() => void handleApply()}
            onClear={() => setPreview(null)}
          />
        )}
      </div>
    </ToneSettingsSection>
  );
}
