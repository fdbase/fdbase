/**
 * ModelsHomeView — Level-1 minimal Models & Providers screen:
 * - Clean header with icon-only `···` overflow menu and single primary CTA ("Add Provider")
 * - Default Preferences card (`ModelDefaultsCard`)
 * - Minimal Providers list (`ProviderListSection`)
 * - 4 dedicated secondary-page navigation rows (Role Routing / Fallback / Local Models / All Models)
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { GatewayModelItem, ProviderSummary, ProviderTestResponse } from "../../lib/types";
import {
  MOTION,
  resolveMotionStyle,
  ToneButton,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
} from "../../ui";
import { ModelDefaultsCard } from "./ModelDefaultsCard";
import { ProviderListSection } from "./ProviderListSection";
import { studioText } from "./providerTemplates";
import {
  SettingsGroupCard,
  SettingsNavRow,
  SettingsPageHeader,
  SettingsSectionHeading,
} from "./SettingsPrimitives";

export interface ModelsHomeViewProps {
  providers: () => ProviderSummary[];
  gatewayModels: () => GatewayModelItem[];
  loading: () => boolean;
  loadError: () => string | null;
  probeResults: () => Record<string, ProviderTestResponse>;
  batchTesting: () => boolean;
  readOnly?: boolean;
  rolesSummary: () => string;
  fallbackSummary: () => string;
  discoverySummary: () => string;
  catalogSummary: () => string;
  onRefresh: () => void;
  onBatchTest: () => void;
  onExportTemplate: () => void;
  onOpenImportTemplate: () => void;
  onOpenAdd: () => void;
  onOpenDetail: (providerId: string) => void;
  onToggleEnabled: (prov: ProviderSummary, enabled: boolean) => void;
  onOpenRoles: () => void;
  onOpenFallback: () => void;
  onOpenDiscovery: () => void;
  onOpenCatalog: () => void;
}

export function ModelsHomeView(props: ModelsHomeViewProps): JSX.Element {
  const toolsOpen = signal(false);
  const isReadOnly = () => Boolean(props.readOnly);

  return (
    <View class="gap-5">
      <SettingsPageHeader
        title={t("settings.nav.models")}
        actions={
          <>
            <TonePopover
              open={toolsOpen()}
              onOpenChange={({ open }) => toolsOpen.set(open)}
              placement="bottom"
              align="end"
              accessibilityLabel={studioText("moreTools")}
              trigger={
                <Button
                  testID="models-more-tools-btn"
                  accessibilityLabel={studioText("moreTools")}
                  style={resolveMotionStyle(MOTION.press)}
                  class="w-8 h-8 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.97]"
                >
                  <ToneIcon name="more-horizontal" size={16} class="tint-ink-secondary" />
                </Button>
              }
            >
              <TonePopoverContent class="w-[188px]">
                <Button
                  testID="models-refresh-btn"
                  disabled={props.loading()}
                  onPress={() => {
                    toolsOpen.set(false);
                    props.onRefresh();
                  }}
                  class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                >
                  <ToneIcon name="refresh-cw" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{t("settings.ai.refresh")}</Text>
                </Button>
                <Button
                  testID="providers-batch-test-btn"
                  disabled={
                    props.providers().filter((p) => p.enabled).length === 0 || props.batchTesting()
                  }
                  onPress={() => {
                    toolsOpen.set(false);
                    props.onBatchTest();
                  }}
                  class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                >
                  <ToneIcon name="zap" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{t("settings.providers.test")}</Text>
                </Button>
                <If when={!isReadOnly()}>
                  <Button
                    testID="providers-export-template-btn"
                    onPress={() => {
                      toolsOpen.set(false);
                      props.onExportTemplate();
                    }}
                    class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
                    <Text class="text-base text-foreground">
                      {t("settings.import.exportTemplate")}
                    </Text>
                  </Button>
                  <Button
                    testID="providers-import-template-btn"
                    onPress={() => {
                      toolsOpen.set(false);
                      props.onOpenImportTemplate();
                    }}
                    class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="upload" size={13} class="tint-ink-secondary" />
                    <Text class="text-base text-foreground">{t("settings.mcp.importJson")}</Text>
                  </Button>
                </If>
              </TonePopoverContent>
            </TonePopover>

            <If when={!isReadOnly()}>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.providers.add")}
                testID="models-add-provider-btn"
                onPress={props.onOpenAdd}
              />
            </If>
          </>
        }
      />

      <ModelDefaultsCard gatewayModels={props.gatewayModels} />

      <ProviderListSection
        providers={props.providers}
        loading={props.loading}
        loadError={props.loadError}
        probeResults={props.probeResults}
        readOnly={isReadOnly()}
        onOpenDetail={props.onOpenDetail}
        onOpenAdd={props.onOpenAdd}
        onToggleEnabled={props.onToggleEnabled}
      />

      <View class="gap-2">
        <SettingsSectionHeading title={t("settings.models.section.advanced")} />
        <SettingsGroupCard testID="models-subpages-card">
          <SettingsNavRow
            icon="sliders-horizontal"
            title={t("settings.models.entry.roles")}
            summary={props.rolesSummary()}
            borderBottom={true}
            testID="models-nav-roles"
            onPress={props.onOpenRoles}
          />
          <SettingsNavRow
            icon="shield"
            title={t("settings.models.entry.fallback")}
            summary={props.fallbackSummary()}
            borderBottom={true}
            testID="models-nav-fallback"
            onPress={props.onOpenFallback}
          />
          <SettingsNavRow
            icon="laptop"
            title={t("settings.models.entry.discovery")}
            summary={props.discoverySummary()}
            borderBottom={true}
            testID="models-nav-discovery"
            onPress={props.onOpenDiscovery}
          />
          <SettingsNavRow
            icon="cpu"
            title={t("settings.models.entry.catalog")}
            summary={props.catalogSummary()}
            testID="models-nav-catalog"
            onPress={props.onOpenCatalog}
          />
        </SettingsGroupCard>
      </View>
    </View>
  );
}
