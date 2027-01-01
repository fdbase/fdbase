/**
 * InstanceScopeHeader — ZC-30 shared scope banner mounted atop instance-scoped
 * settings panes (Providers, Plugins/MCP) showing Portable PG17 vs Enterprise origin,
 * Admin Writable vs Member Read-only badge, and quick server switching.
 */
import { type JSX, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  activeServer,
  activeServerId,
  currentUser,
  servers,
  switchServer,
} from "../../lib/store";
import { G2, ToneBadge, ToneButton } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { st } from "./settingsI18n";

export interface InstanceScopeHeaderProps {
  onOpenLocalHarness?: () => void;
}

export function isCurrentUserOrgAdmin(): boolean {
  const role = (currentUser().role ?? "").trim().toLowerCase();
  return role !== "member" && role !== "viewer";
}

export function InstanceScopeHeader(props: InstanceScopeHeaderProps): JSX.Element {
  const srv = () => activeServer();
  const isLocal = () => Boolean(srv()?.isLocal || activeServerId() === "local");
  const writable = () => isCurrentUserOrgAdmin();

  const serverItems = (): SelectItem[] =>
    servers().map((s) => ({
      value: s.id,
      title: `${s.name} (${s.isLocal ? st("scope.portablePg") : s.origin})`,
    }));

  return (
    <View
      style={G2}
      testID="instance-scope-header"
      class="rounded-[12px] bg-tint-group border border-border px-4 py-2.5 gap-2"
    >
      <View class="flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-1 min-w-0 flex-row items-center gap-2 flex-wrap">
          <ToneBadge
            label={isLocal() ? st("scope.portablePg") : st("scope.enterpriseServer")}
            tone={isLocal() ? "accent" : "neutral"}
          />
          <Text
            testID="instance-scope-name"
            class="text-sm font-medium text-foreground truncate"
          >
            {srv()?.name || "Local PG17"}
          </Text>
          <If when={Boolean(srv()?.origin)}>
            <Text class="text-xs font-mono text-ink-tertiary truncate max-w-[240px]">
              {srv()?.origin}
            </Text>
          </If>
          <ToneBadge
            label={writable() ? st("scope.adminWritable") : st("scope.memberReadOnly")}
            tone={writable() ? "success" : "warning"}
          />
        </View>

        <If when={servers().length > 1}>
          <StyledSelect
            items={serverItems()}
            value={activeServerId()}
            accessibilityLabel={st("scope.switchServer")}
            testID="instance-scope-switcher"
            class="w-[210px] shrink-0"
            onChange={(nextId) => {
              if (nextId && nextId !== activeServerId()) {
                void switchServer(nextId);
              }
            }}
          />
        </If>
      </View>

      <If when={!writable()}>
        <View
          testID="instance-scope-readonly-banner"
          class="flex-row items-center justify-between gap-3 pt-1 border-t border-border"
        >
          <Text class="flex-1 text-xs text-ink-secondary">
            {st("scope.memberGuide")}
          </Text>
          <If when={Boolean(props.onOpenLocalHarness)}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={st("scope.goLocalHarness")}
              testID="instance-scope-go-harness"
              onPress={() => props.onOpenLocalHarness?.()}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
