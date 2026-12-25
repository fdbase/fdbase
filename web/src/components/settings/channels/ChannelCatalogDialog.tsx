import { ChannelLogo } from "@/components/ProviderLogo";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { useI18n } from "@/lib/i18n";

import { OFFICIAL_PLUGIN_PRESETS, type OfficialPluginPreset } from "./channels-utils";

export interface ChannelCatalogDialogProps {
  open: boolean;
  onClose: () => void;
  onSelectOfficialPlugin: (preset: OfficialPluginPreset) => void;
}

export function ChannelCatalogDialog({
  open,
  onClose,
  onSelectOfficialPlugin,
}: ChannelCatalogDialogProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <ToneDialog
      open={open}
      onClose={onClose}
      title={isZh ? "选择消息通道插件模板" : "Channel Plugin Directory"}
      maxWidth="lg"
      locale={toneLocale}
      footer={
        <ToneButton variant="secondary" size="sm" onClick={onClose}>
          {t("common.close")}
        </ToneButton>
      }
    >
      <div className="tone-scrollbar max-h-[68vh] space-y-4 overflow-y-auto pr-1">
        <div className="space-y-2">
          <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
            {t("ops.settings.channels.officialPluginsTitle")}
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
                    name={t(preset.titleKey)}
                    size={20}
                    variant="duotone"
                  />
                }
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{t(preset.titleKey)}</span>
                    <ToneBadge tone="neutral">{t(preset.cardTierKey)}</ToneBadge>
                  </span>
                }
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
      </div>
    </ToneDialog>
  );
}
