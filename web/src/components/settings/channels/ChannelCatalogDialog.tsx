import { ChannelLogo } from "@/components/ProviderLogo";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";

import {
  BUILTIN_PRESETS,
  type BuiltinPreset,
  OFFICIAL_PLUGIN_PRESETS,
  type OfficialPluginPreset,
  resolveChannelLogoKey,
} from "./channels-utils";

export interface ChannelCatalogDialogProps {
  open: boolean;
  onClose: () => void;
  onSelectBuiltin: (preset: BuiltinPreset) => void;
  onSelectOfficialPlugin: (preset: OfficialPluginPreset) => void;
}

export function ChannelCatalogDialog({
  open,
  onClose,
  onSelectBuiltin,
  onSelectOfficialPlugin,
}: ChannelCatalogDialogProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={isZh ? "选择消息通道模板" : "Channel Integration Directory"}
      maxWidth="lg"
      locale={toneLocale}
      footer={
        <ToneButton variant="secondary" size="sm" onClick={onClose}>
          {t("common.close")}
        </ToneButton>
      }
    >
      <div className="tone-scrollbar max-h-[68vh] space-y-5 overflow-y-auto pr-1">
        <div className="space-y-2">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
            {t("settings.channels.builtinTitle")}
          </div>
          <ToneListGroup>
            {BUILTIN_PRESETS.map((preset) => (
              <ToneListCell
                key={preset.slug}
                wrap
                onClick={() => {
                  onClose();
                  onSelectBuiltin(preset);
                }}
                leadingIcon={
                  <ChannelLogo
                    channel={resolveChannelLogoKey(preset)}
                    name={t(preset.titleKey)}
                    size={20}
                    variant="duotone"
                  />
                }
                title={t(preset.titleKey)}
                description={t(preset.descKey)}
                value={
                  <span className="font-mono text-[length:var(--tone-text-xs)]">
                    {preset.badge}
                  </span>
                }
              />
            ))}
          </ToneListGroup>
        </div>

        <div className="space-y-2">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
            {tOps("ops.settings.channels.officialPluginsTitle")}
          </div>
          <ToneListGroup>
            {OFFICIAL_PLUGIN_PRESETS.map((preset) => (
              <ToneListCell
                key={preset.id}
                wrap
                onClick={() => {
                  onClose();
                  onSelectOfficialPlugin(preset);
                }}
                leadingIcon={
                  <ChannelLogo
                    channel={preset.provider}
                    name={tOps(preset.titleKey)}
                    size={20}
                    variant="duotone"
                  />
                }
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{tOps(preset.titleKey)}</span>
                    <ToneBadge tone="neutral">{tOps(preset.cardTierKey)}</ToneBadge>
                  </span>
                }
                description={tOps(preset.descKey)}
                value={
                  <span className="font-mono text-[length:var(--tone-text-xs)]">
                    {preset.badge}
                  </span>
                }
              />
            ))}
          </ToneListGroup>
        </div>
      </div>
    </ToneDialog>
  );
}
