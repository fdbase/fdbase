import { Pencil, Plug, Plus, Radio, ShieldCheck, Trash2 } from "lucide-react";
import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { api } from "@/api";
import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiOps, type MCPProbeResult, useOpsT } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type {
  MCPExposure,
  MCPServerItem,
  MCPTransport,
  SkillItem,
  SkillScanResponse,
  SpaceSummary,
} from "@/types";

import { SkillsMcpDialogs } from "./SkillsMcpDialogs";
import {
  BUILTIN_SKILL_TEMPLATES,
  type BuiltinSkillTemplate,
  buildSkillFilterScopeOptions,
  extractLocalFrontmatterPreview,
  filterSkillsByScope,
  ORG_SCOPE_VALUE,
  resolveMcpRuntimeHintKind,
  slugifySkillFilename,
  validateMcpDraft,
  validateSkillDraft,
} from "./skills-mcp-helpers";

export interface SkillsMcpTabProps {
  skills: SkillItem[];
  mcpServers: MCPServerItem[];
  onSkillsChange: (updater: (prev: SkillItem[]) => SkillItem[]) => void;
  onMcpServersChange: (updater: (prev: MCPServerItem[]) => MCPServerItem[]) => void;
  onTestInPlayground?: (serverId: string) => void;
}

export function SkillsMcpTab({
  skills,
  mcpServers,
  onSkillsChange,
  onMcpServersChange,
  onTestInPlayground,
}: SkillsMcpTabProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  // Spaces for scope selection & badge labels
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [scopeFilter, setScopeFilter] = useState<string>("all");

  useEffect(() => {
    let active = true;
    void api
      .listSpaces()
      .then((list) => {
        if (active && Array.isArray(list)) setSpaces(list);
      })
      .catch(() => {
        // Non-blocking: spaces selector gracefully falls back to Org-wide only.
      });
    return () => {
      active = false;
    };
  }, []);

  const spaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const sp of spaces) {
      map.set(sp.id, sp.name || sp.slug);
    }
    return map;
  }, [spaces]);

  // Skill dialog state
  const [skillDialogOpen, setSkillDialogOpen] = useState(false);
  const [editingSkill, setEditingSkill] = useState<SkillItem | null>(null);
  const [savingSkill, setSavingSkill] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);
  const [skillSlug, setSkillSlug] = useState("");
  const [skillName, setSkillName] = useState("");
  const [skillDescription, setSkillDescription] = useState("");
  const [skillVersion, setSkillVersion] = useState("1.0.0");
  const [skillSpaceId, setSkillSpaceId] = useState<string>(ORG_SCOPE_VALUE);
  const [skillContent, setSkillContent] = useState(BUILTIN_SKILL_TEMPLATES[0].content);
  const [scanningSkill, setScanningSkill] = useState(false);
  const [scanResult, setScanResult] = useState<SkillScanResponse | null>(null);
  const [dragOverMd, setDragOverMd] = useState(false);
  const [togglingSkillId, setTogglingSkillId] = useState<string | null>(null);
  const [deleteSkillTarget, setDeleteSkillTarget] = useState<SkillItem | null>(null);
  const [deletingSkill, setDeletingSkill] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // MCP dialog & probe state
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false);
  const [editingMcp, setEditingMcp] = useState<MCPServerItem | null>(null);
  const [savingMcp, setSavingMcp] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpSlug, setMcpSlug] = useState("");
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<MCPTransport>("streamable_http");
  const [mcpEndpoint, setMcpEndpoint] = useState("");
  const [mcpExposure, setMcpExposure] = useState<MCPExposure>("deferred");
  const [mcpAuthToken, setMcpAuthToken] = useState("");
  const [togglingMcpId, setTogglingMcpId] = useState<string | null>(null);
  const [deleteMcpTarget, setDeleteMcpTarget] = useState<MCPServerItem | null>(null);
  const [deletingMcp, setDeletingMcp] = useState(false);
  const [probingMcpId, setProbingMcpId] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, MCPProbeResult>>({});

  const skillScopeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: ORG_SCOPE_VALUE, label: tOps("ops.devStudio.skills.scopeOrg") },
      ...spaces.map((sp) => ({
        value: sp.id,
        label: sp.name || sp.slug,
      })),
    ],
    [spaces, tOps],
  );

  const hasSpaceScopedSkills = useMemo(() => skills.some((s) => Boolean(s.space_id)), [skills]);

  const filterScopeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      buildSkillFilterScopeOptions(skills, spaceNameById, {
        all: tOps("ops.devStudio.skills.filterScopeAll"),
        org: tOps("ops.devStudio.skills.filterScopeOrg"),
      }),
    [skills, spaceNameById, tOps],
  );

  const filteredSkills = useMemo(
    () => filterSkillsByScope(skills, scopeFilter),
    [skills, scopeFilter],
  );

  const mcpTransportOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "streamable_http", label: "Streamable HTTP" },
      { value: "stdio", label: "Stdio" },
    ],
    [],
  );

  const mcpExposureOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "deferred", label: t("devStudio.mcp.dialog.exposure.deferred") },
      { value: "eager", label: t("devStudio.mcp.dialog.exposure.eager") },
    ],
    [t],
  );

  // --- Skill handlers ---

  function openNewSkillDialog() {
    const tpl = BUILTIN_SKILL_TEMPLATES[0];
    setEditingSkill(null);
    setSkillError(null);
    setScanResult(null);
    setSkillSlug("");
    setSkillName("");
    setSkillDescription("");
    setSkillVersion("1.0.0");
    setSkillSpaceId(ORG_SCOPE_VALUE);
    setSkillContent(tpl.content);
    setSkillDialogOpen(true);
  }

  function openEditSkillDialog(skill: SkillItem) {
    setEditingSkill(skill);
    setSkillError(null);
    setScanResult(null);
    setSkillSlug(skill.slug);
    setSkillName(skill.name || skill.slug);
    setSkillDescription(skill.description || "");
    setSkillVersion(skill.version || "1.0.0");
    setSkillSpaceId(skill.space_id || ORG_SCOPE_VALUE);
    setSkillContent(skill.content_md || "");
    setSkillDialogOpen(true);
  }

  function applyTemplate(tpl: BuiltinSkillTemplate) {
    if (!editingSkill) {
      setSkillSlug(tpl.slug);
    }
    setSkillName(tpl.name);
    setSkillDescription(tpl.description);
    setSkillVersion(tpl.version);
    setSkillContent(tpl.content);
    setSkillError(null);
    setScanResult(null);
  }

  async function runSkillScan(contentOverride?: string) {
    const content = (contentOverride ?? skillContent).trim();
    if (!content || scanningSkill) return;
    setScanningSkill(true);
    setSkillError(null);
    try {
      const res = await api.scanSkill(content);
      setScanResult(res);
      if (res.frontmatter) {
        if (!skillName.trim() && res.frontmatter.name) setSkillName(res.frontmatter.name);
        if (!skillDescription.trim() && res.frontmatter.description) {
          setSkillDescription(res.frontmatter.description);
        }
        if (res.frontmatter.version && skillVersion === "1.0.0") {
          setSkillVersion(res.frontmatter.version);
        }
      }
    } catch (err) {
      setSkillError(formatHumanError(err, t).message);
    } finally {
      setScanningSkill(false);
    }
  }

  async function handleImportedMarkdownFile(file: File) {
    const text = await file.text();
    setSkillContent(text);
    setSkillError(null);
    if (!editingSkill && !skillSlug.trim()) {
      setSkillSlug(slugifySkillFilename(file.name));
    }
    const localFm = extractLocalFrontmatterPreview(text);
    if (localFm?.name && !skillName.trim()) setSkillName(localFm.name);
    if (localFm?.description && !skillDescription.trim()) setSkillDescription(localFm.description);
    if (localFm?.version) setSkillVersion(localFm.version);
    toneToast.success(tOps("ops.devStudio.skills.importLoadedToast", { name: file.name }));
    void runSkillScan(text);
  }

  function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) {
      void handleImportedMarkdownFile(file);
    }
  }

  function handleMarkdownDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOverMd(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleImportedMarkdownFile(file);
    }
  }

  async function handleSaveSkill() {
    if (savingSkill) return;
    const validated = validateSkillDraft({
      editing: Boolean(editingSkill),
      slug: skillSlug,
      content: skillContent,
    });
    if (!validated.ok) {
      setSkillError(t("devStudio.skills.dialog.requiredError"));
      return;
    }
    setSavingSkill(true);
    setSkillError(null);
    try {
      if (editingSkill) {
        const updated = await apiOps.updateSkill(editingSkill.id, {
          name: skillName.trim() || undefined,
          description: skillDescription.trim() || undefined,
          version: skillVersion.trim() || editingSkill.version,
          content: validated.content,
        });
        onSkillsChange((prev) =>
          prev.map((s) => (s.id === editingSkill.id ? { ...s, ...updated } : s)),
        );
        toneToast.success(tOps("ops.devStudio.skills.updatedToast", { slug: editingSkill.slug }));
      } else {
        const created = await api.createSkill({
          slug: validated.slug,
          name: skillName.trim() || undefined,
          description: skillDescription.trim() || undefined,
          version: skillVersion.trim() || "1.0.0",
          space_id: skillSpaceId === ORG_SCOPE_VALUE ? undefined : skillSpaceId,
          content_md: validated.content,
          enabled: true,
        });
        onSkillsChange((prev) => [created, ...prev]);
        toneToast.success(t("devStudio.skills.createdToast", { slug: created.slug }));
      }
      setSkillDialogOpen(false);
    } catch (err) {
      setSkillError(formatHumanError(err, t).message);
    } finally {
      setSavingSkill(false);
    }
  }

  async function handleToggleSkill(skill: SkillItem) {
    if (togglingSkillId) return;
    setTogglingSkillId(skill.id);
    try {
      const updated = await apiOps.updateSkill(skill.id, { enabled: !skill.enabled });
      onSkillsChange((prev) =>
        prev.map((s) =>
          s.id === skill.id ? { ...s, enabled: updated.enabled ?? !skill.enabled } : s,
        ),
      );
      toneToast.success(tOps("ops.devStudio.skills.updatedToast", { slug: skill.slug }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setTogglingSkillId(null);
    }
  }

  async function handleDeleteSkill() {
    if (!deleteSkillTarget || deletingSkill) return;
    const target = deleteSkillTarget;
    setDeletingSkill(true);
    try {
      await apiOps.deleteSkill(target.id);
      onSkillsChange((prev) => prev.filter((s) => s.id !== target.id));
      setDeleteSkillTarget(null);
      toneToast.success(tOps("ops.devStudio.skills.deletedToast", { slug: target.slug }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setDeletingSkill(false);
    }
  }

  // --- MCP handlers ---

  function openNewMcpDialog() {
    setEditingMcp(null);
    setMcpError(null);
    setMcpSlug("");
    setMcpName("");
    setMcpTransport("streamable_http");
    setMcpEndpoint("");
    setMcpExposure("deferred");
    setMcpAuthToken("");
    setMcpDialogOpen(true);
  }

  function openEditMcpDialog(srv: MCPServerItem) {
    setEditingMcp(srv);
    setMcpError(null);
    setMcpSlug(srv.slug);
    setMcpName(srv.name || srv.slug);
    setMcpTransport(srv.transport);
    setMcpEndpoint(srv.endpoint_url);
    setMcpExposure(srv.exposure);
    setMcpAuthToken("");
    setMcpDialogOpen(true);
  }

  async function handleSaveMcp() {
    if (savingMcp) return;
    const validated = validateMcpDraft({
      editing: Boolean(editingMcp),
      slug: mcpSlug,
      endpoint: mcpEndpoint,
    });
    if (!validated.ok) {
      setMcpError(t("devStudio.mcp.dialog.requiredError"));
      return;
    }
    setSavingMcp(true);
    setMcpError(null);
    try {
      if (editingMcp) {
        const updated = await apiOps.updateMCPServer(editingMcp.id, {
          name: mcpName.trim() || editingMcp.slug,
          transport: mcpTransport,
          endpoint_url: validated.endpoint,
          exposure: mcpExposure,
          ...(mcpAuthToken.trim() ? { auth_config: { token: mcpAuthToken.trim() } } : {}),
        });
        onMcpServersChange((prev) =>
          prev.map((m) => (m.id === editingMcp.id ? { ...m, ...updated } : m)),
        );
        toneToast.success(tOps("ops.devStudio.mcp.updatedToast", { slug: editingMcp.slug }));
      } else {
        const created = await api.createMCPServer({
          slug: validated.slug,
          name: mcpName.trim() || validated.slug,
          transport: mcpTransport,
          endpoint_url: validated.endpoint,
          exposure: mcpExposure,
          auth_token: mcpAuthToken.trim() || undefined,
          enabled: true,
        });
        onMcpServersChange((prev) => [created, ...prev]);
        toneToast.success(t("devStudio.mcp.createdToast", { slug: created.slug }));
      }
      setMcpDialogOpen(false);
    } catch (err) {
      setMcpError(formatHumanError(err, t).message);
    } finally {
      setSavingMcp(false);
    }
  }

  async function handleToggleMcp(srv: MCPServerItem) {
    if (togglingMcpId) return;
    setTogglingMcpId(srv.id);
    try {
      const updated = await apiOps.updateMCPServer(srv.id, { enabled: !srv.enabled });
      onMcpServersChange((prev) =>
        prev.map((m) => (m.id === srv.id ? { ...m, enabled: updated.enabled ?? !srv.enabled } : m)),
      );
      toneToast.success(tOps("ops.devStudio.mcp.updatedToast", { slug: srv.slug }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setTogglingMcpId(null);
    }
  }

  async function handleDeleteMcp() {
    if (!deleteMcpTarget || deletingMcp) return;
    const target = deleteMcpTarget;
    setDeletingMcp(true);
    try {
      await apiOps.deleteMCPServer(target.id);
      onMcpServersChange((prev) => prev.filter((m) => m.id !== target.id));
      setDeleteMcpTarget(null);
      toneToast.success(tOps("ops.devStudio.mcp.deletedToast", { slug: target.slug }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setDeletingMcp(false);
    }
  }

  async function handleProbeMcp(srv: MCPServerItem) {
    if (probingMcpId) return;
    setProbingMcpId(srv.id);
    try {
      const res = await apiOps.probeMCPServer(srv.id);
      setProbeResults((prev) => ({ ...prev, [srv.id]: res }));
      if (res.ok) {
        toneToast.success(tOps("ops.devStudio.mcp.probeOk", { count: res.tools?.length ?? 0 }));
      } else {
        toneToast.error(
          tOps("ops.devStudio.mcp.probeFail", { error: res.error || res.message || "unreachable" }),
        );
      }
    } catch (err) {
      const msg = formatHumanError(err, t).message;
      setProbeResults((prev) => ({
        ...prev,
        [srv.id]: { ok: false, reachable: false, error: msg },
      }));
      toneToast.error(tOps("ops.devStudio.mcp.probeFail", { error: msg }));
    } finally {
      setProbingMcpId(null);
    }
  }

  function handleSkillKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSaveSkill();
    }
  }

  function handleMcpKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSaveMcp();
    }
  }

  return (
    <div className="grid min-w-0 max-w-full gap-5 lg:grid-cols-2 lg:items-start">
      {/* Skills */}
      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex-wrap items-center gap-2">
          <ToneCardTitle className="flex min-w-0 items-center gap-2">
            <ShieldCheck
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="truncate">{t("devStudio.skills.title")}</span>
          </ToneCardTitle>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {hasSpaceScopedSkills && (
              <div className="w-full sm:w-36">
                <ToneSelect
                  size="sm"
                  value={scopeFilter}
                  onValueChange={setScopeFilter}
                  options={filterScopeOptions}
                  aria-label={tOps("ops.devStudio.skills.scopeLabel")}
                />
              </div>
            )}
            <ToneButton
              variant="primary"
              size="sm"
              className="shrink-0"
              onClick={openNewSkillDialog}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("devStudio.skills.newBtn")}
            </ToneButton>
          </div>
        </ToneCardHeader>
        <ToneCardContent className={filteredSkills.length === 0 ? "p-5" : "px-4 py-1"}>
          {filteredSkills.length === 0 ? (
            <ToneEmptyState
              compact
              illustration={<DevstudioBlocksIllustration size="sm" animated />}
              title={t("devStudio.skills.empty")}
            />
          ) : (
            <ToneAccordion
              type="multiple"
              items={filteredSkills.map((skill): ToneAccordionItem => {
                const fm =
                  skill.frontmatter ||
                  (skill.content_md ? extractLocalFrontmatterPreview(skill.content_md) : null);
                const scopeLabel = skill.space_id
                  ? tOps("ops.devStudio.skills.scopeSpaceBadge", {
                      name: spaceNameById.get(skill.space_id) || skill.space_id.slice(0, 8),
                    })
                  : tOps("ops.devStudio.skills.scopeOrgBadge");
                const desc = skill.description || fm?.description;
                const triggers = fm?.triggers ?? [];
                const allowedTools = fm?.allowed_tools ?? [];

                return {
                  id: skill.id || skill.slug,
                  title: (
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <span
                        className={
                          skill.enabled
                            ? "font-mono text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
                            : "font-mono text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-muted)]"
                        }
                      >
                        {skill.slug}
                      </span>
                      <ToneBadge tone="neutral">{scopeLabel}</ToneBadge>
                      {skill.scan_report?.safe !== false && skill.scan_safe !== false && (
                        <ToneBadge tone="success">
                          {tOps("ops.devStudio.skills.scanBadgePassed")}
                        </ToneBadge>
                      )}
                    </span>
                  ),
                  meta: `v${skill.version || "1.0.0"} · ${skill.enabled ? t("common.enabled") : t("common.disabled")}`,
                  content: (
                    <div className="space-y-3">
                      {desc && (
                        <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
                          {desc}
                        </p>
                      )}

                      {(triggers.length > 0 || allowedTools.length > 0) && (
                        <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--tone-text-xs)]">
                          {triggers.length > 0 && (
                            <span className="inline-flex flex-wrap items-center gap-1 text-[var(--tone-ink-muted)]">
                              <span>{tOps("ops.devStudio.skills.triggersLabel")}:</span>
                              {triggers.map((tr) => (
                                <ToneBadge key={tr} tone="neutral" className="font-mono">
                                  {tr}
                                </ToneBadge>
                              ))}
                            </span>
                          )}
                          {allowedTools.length > 0 && (
                            <span className="inline-flex flex-wrap items-center gap-1 text-[var(--tone-ink-muted)]">
                              <span>{tOps("ops.devStudio.skills.allowedToolsLabel")}:</span>
                              {allowedTools.map((tool) => (
                                <ToneBadge key={tool} tone="neutral" className="font-mono">
                                  {tool}
                                </ToneBadge>
                              ))}
                            </span>
                          )}
                        </div>
                      )}

                      <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {tOps("ops.devStudio.skills.progressiveHint", { slug: skill.slug })}
                      </div>

                      {skill.source_path && (
                        <div className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {skill.source_path}
                        </div>
                      )}
                      {skill.content_md && (
                        <ToneCodeBlock
                          title="SKILL.md"
                          language="markdown"
                          code={skill.content_md}
                          showLineNumbers={false}
                          showWrapToggle={false}
                          defaultWrap
                          maxHeight={160}
                          locale={toneLocale}
                          className="min-w-0 max-w-full"
                        />
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <ToneSwitch
                          tone="primary"
                          checked={skill.enabled}
                          disabled={togglingSkillId === skill.id}
                          label={skill.enabled ? t("common.enabled") : t("common.disabled")}
                          aria-label={
                            skill.enabled
                              ? tOps("ops.devStudio.togglePause")
                              : tOps("ops.devStudio.toggleEnable")
                          }
                          onCheckedChange={() => void handleToggleSkill(skill)}
                          locale={toneLocale}
                        />
                        <span className="inline-flex items-center gap-1.5">
                          <ToneTooltip content={tOps("ops.workflows.editBtn")}>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              className="tone-touch-target"
                              aria-label={`${tOps("ops.workflows.editBtn")} ${skill.slug}`}
                              onClick={() => openEditSkillDialog(skill)}
                            >
                              <Pencil
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </ToneTooltip>
                          <ToneTooltip content={t("common.delete")}>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`${t("common.delete")} ${skill.slug}`}
                              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                              onClick={() => setDeleteSkillTarget(skill)}
                            >
                              <Trash2
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </ToneTooltip>
                        </span>
                      </div>
                    </div>
                  ),
                };
              })}
            />
          )}
        </ToneCardContent>
      </ToneCard>

      {/* MCP Servers */}
      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex-wrap items-center gap-2">
          <ToneCardTitle className="flex min-w-0 items-center gap-2">
            <EcosystemLogo tool="mcp" name="MCP" size={18} variant="duotone" />
            <span className="truncate">{t("devStudio.mcp.title")}</span>
          </ToneCardTitle>
          <ToneButton variant="secondary" size="sm" className="shrink-0" onClick={openNewMcpDialog}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("devStudio.mcp.newBtn")}
          </ToneButton>
        </ToneCardHeader>
        <ToneCardContent className={mcpServers.length === 0 ? "p-5" : "px-4 py-1"}>
          {mcpServers.length === 0 ? (
            <ToneEmptyState
              compact
              illustration={<DevstudioBlocksIllustration size="sm" animated />}
              title={t("devStudio.mcp.empty")}
            />
          ) : (
            <ToneAccordion
              type="multiple"
              items={mcpServers.map((srv): ToneAccordionItem => {
                const probe = probeResults[srv.id];
                const hintKind = resolveMcpRuntimeHintKind(srv.transport, srv.exposure);
                const runtimeHint =
                  hintKind === "stdio"
                    ? tOps("ops.devStudio.mcp.stdioHint")
                    : hintKind === "eager"
                      ? tOps("ops.devStudio.mcp.runtimeHintEager", { slug: srv.slug })
                      : tOps("ops.devStudio.mcp.runtimeHintDeferred");
                return {
                  id: srv.id || srv.slug,
                  title: (
                    <span className="inline-flex items-center gap-1.5">
                      <EcosystemLogo tool="mcp" name={srv.slug} size={14} variant="duotone" />
                      <span
                        className={
                          srv.enabled
                            ? "font-mono text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
                            : "font-mono text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-muted)]"
                        }
                      >
                        {srv.slug}
                      </span>
                    </span>
                  ),
                  meta: `${srv.transport} · ${srv.exposure}`,
                  content: (
                    <div className="space-y-3">
                      <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {srv.endpoint_url}
                      </div>
                      <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {runtimeHint}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <ToneSwitch
                          tone="primary"
                          checked={srv.enabled}
                          disabled={togglingMcpId === srv.id}
                          label={srv.enabled ? t("common.enabled") : t("common.disabled")}
                          aria-label={
                            srv.enabled
                              ? tOps("ops.devStudio.togglePause")
                              : tOps("ops.devStudio.toggleEnable")
                          }
                          onCheckedChange={() => void handleToggleMcp(srv)}
                          locale={toneLocale}
                        />
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          {onTestInPlayground && (
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              onClick={() => onTestInPlayground(srv.id)}
                            >
                              <Plug
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {toneLocale === "zh" ? "调试台调用" : "Playground"}
                            </ToneButton>
                          )}
                          <ToneButton
                            variant="secondary"
                            size="xs"
                            loading={probingMcpId === srv.id}
                            onClick={() => void handleProbeMcp(srv)}
                          >
                            <Radio
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {probingMcpId === srv.id
                              ? tOps("ops.devStudio.mcp.probing")
                              : tOps("ops.devStudio.mcp.probeBtn")}
                          </ToneButton>
                          <ToneTooltip content={tOps("ops.workflows.editBtn")}>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              className="tone-touch-target"
                              aria-label={`${tOps("ops.workflows.editBtn")} ${srv.slug}`}
                              onClick={() => openEditMcpDialog(srv)}
                            >
                              <Pencil
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </ToneTooltip>
                          <ToneTooltip content={t("common.delete")}>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`${t("common.delete")} ${srv.slug}`}
                              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                              onClick={() => setDeleteMcpTarget(srv)}
                            >
                              <Trash2
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </ToneTooltip>
                        </span>
                      </div>

                      {probe && (
                        <ToneCallout
                          tone={probe.ok ? "success" : "destructive"}
                          title={null}
                          action={
                            !probe.ok ? (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                loading={probingMcpId === srv.id}
                                onClick={() => void handleProbeMcp(srv)}
                              >
                                {t("common.retry")}
                              </ToneButton>
                            ) : undefined
                          }
                          locale={toneLocale}
                        >
                          {probe.ok ? (
                            <div className="space-y-1 text-[length:var(--tone-text-xs)]">
                              <div className="flex flex-wrap items-center gap-2 text-[var(--tone-ink)]">
                                <ToneBadge tone="neutral" className="tone-tabular">
                                  {tOps("ops.devStudio.mcp.toolsFound", {
                                    count: probe.tools?.length ?? 0,
                                  })}
                                </ToneBadge>
                                {probe.server_name && (
                                  <span className="font-mono text-[var(--tone-ink-secondary)]">
                                    {probe.server_name}
                                    {probe.server_version ? `@${probe.server_version}` : ""}
                                  </span>
                                )}
                                {typeof probe.latency_ms === "number" && (
                                  <span className="font-sans tone-tabular text-[var(--tone-ink-muted)]">
                                    {probe.latency_ms}ms
                                  </span>
                                )}
                              </div>
                              {probe.tools && probe.tools.length > 0 && (
                                <div className="mt-1.5 max-h-40 min-w-0 space-y-1 overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-2">
                                  {probe.tools.map((tool) => (
                                    <div key={tool.name} className="break-words text-xs">
                                      <span className="break-all font-mono font-medium text-[var(--tone-ink)]">
                                        {tool.name}
                                      </span>
                                      {tool.description && (
                                        <span className="ml-1.5 text-[var(--tone-ink-muted)]">
                                          — {tool.description}
                                        </span>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
                              {probe.error || probe.message || t("devStudio.mcp.unreachableHint")}
                            </span>
                          )}
                        </ToneCallout>
                      )}
                    </div>
                  ),
                };
              })}
            />
          )}
        </ToneCardContent>
      </ToneCard>

      <SkillsMcpDialogs
        skillDialogOpen={skillDialogOpen}
        onCloseSkillDialog={() => setSkillDialogOpen(false)}
        editingSkill={editingSkill}
        savingSkill={savingSkill}
        skillError={skillError}
        onClearSkillError={() => setSkillError(null)}
        skillSlug={skillSlug}
        onSkillSlugChange={setSkillSlug}
        skillName={skillName}
        onSkillNameChange={setSkillName}
        skillDescription={skillDescription}
        onSkillDescriptionChange={setSkillDescription}
        skillVersion={skillVersion}
        onSkillVersionChange={setSkillVersion}
        skillSpaceId={skillSpaceId}
        onSkillSpaceIdChange={setSkillSpaceId}
        skillScopeOptions={skillScopeOptions}
        skillContent={skillContent}
        onSkillContentChange={setSkillContent}
        scanningSkill={scanningSkill}
        scanResult={scanResult}
        onClearScanResult={() => setScanResult(null)}
        dragOverMd={dragOverMd}
        onDragOverMdChange={setDragOverMd}
        fileInputRef={fileInputRef}
        onFileInputChange={handleFileInputChange}
        onMarkdownDrop={handleMarkdownDrop}
        onApplyTemplate={applyTemplate}
        onRunSkillScan={() => void runSkillScan()}
        onSaveSkill={() => void handleSaveSkill()}
        onSkillKeyDown={handleSkillKeyDown}
        mcpDialogOpen={mcpDialogOpen}
        onCloseMcpDialog={() => setMcpDialogOpen(false)}
        editingMcp={editingMcp}
        savingMcp={savingMcp}
        mcpError={mcpError}
        onClearMcpError={() => setMcpError(null)}
        mcpSlug={mcpSlug}
        onMcpSlugChange={setMcpSlug}
        mcpName={mcpName}
        onMcpNameChange={setMcpName}
        mcpTransport={mcpTransport}
        onMcpTransportChange={setMcpTransport}
        mcpTransportOptions={mcpTransportOptions}
        mcpEndpoint={mcpEndpoint}
        onMcpEndpointChange={setMcpEndpoint}
        mcpExposure={mcpExposure}
        onMcpExposureChange={setMcpExposure}
        mcpExposureOptions={mcpExposureOptions}
        mcpAuthToken={mcpAuthToken}
        onMcpAuthTokenChange={setMcpAuthToken}
        onSaveMcp={() => void handleSaveMcp()}
        onMcpKeyDown={handleMcpKeyDown}
        deleteSkillTarget={deleteSkillTarget}
        deletingSkill={deletingSkill}
        onCancelDeleteSkill={() => setDeleteSkillTarget(null)}
        onConfirmDeleteSkill={() => void handleDeleteSkill()}
        deleteMcpTarget={deleteMcpTarget}
        deletingMcp={deletingMcp}
        onCancelDeleteMcp={() => setDeleteMcpTarget(null)}
        onConfirmDeleteMcp={() => void handleDeleteMcp()}
      />
    </div>
  );
}
