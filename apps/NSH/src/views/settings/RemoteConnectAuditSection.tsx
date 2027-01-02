/** Authorized Devices (DailyLogout vs FullRevoke), Outbound Inventory, Netcheck, and Anti-ClawJacked Pairing Dialog. */
import { type JSX, signal, Text, View } from "nsh";
import type { AuthorizedDeviceRecord, GeneratedPairCodeRecord, NetcheckDiagnostic, OutboundEndpointEntry, PairingConfirmationRequest, PendingSasApprovalRequest } from "../../lib/remoteConnectState";
import { ToneBadge, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import { G2 } from "../agent/motionPresets";
import { SettingsGroupCard } from "./SettingsPrimitives";

export interface RemoteConnectAuditSectionProps {
  isEn: boolean;
  hostId?: string | null;
  devices: readonly AuthorizedDeviceRecord[];
  outboundEndpoints: readonly OutboundEndpointEntry[];
  netcheck: NetcheckDiagnostic | null;
  runningNetcheck: boolean;
  pendingPairing: PairingConfirmationRequest | null;
  generatedPair?: GeneratedPairCodeRecord | null;
  generatingPair?: boolean;
  pendingSasApproval?: PendingSasApprovalRequest | null;
  approvingSas?: boolean;
  onDailyLogout: (deviceId: string) => void;
  onFullRevoke: (deviceId: string) => void;
  onRunNetcheck: () => void;
  onGeneratePair?: () => void;
  onApproveSas?: (grantId: string, sasCode: string, expectedPubkeyB64: string) => void;
  onDismissSas?: () => void;
  onPairingDecision: (approved: boolean) => void;
}

export function RemoteConnectAuditSection(props: RemoteConnectAuditSectionProps): JSX.Element {
  const sasCodeInput = signal("");
  return (
    <View class="gap-4">
      <If when={Boolean(props.onGeneratePair || props.generatedPair || props.pendingSasApproval)}>
        <SettingsGroupCard testID="rc-pairing-card">
          <View class="px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 min-w-0">
              <Text class="text-xs font-medium text-ink-secondary">{props.isEn ? "Device Pairing & 6-Digit SAS Approval" : "设备配对与 6 位 SAS 审批"}</Text>
              <If when={Boolean(props.hostId)}><Text testID="rc-host-id-label" class="text-xs font-mono text-ink-tertiary">{props.hostId ?? ""}</Text></If>
            </View>
            <If when={Boolean(props.onGeneratePair)}>
              <ToneButton variant="secondary" size="sm" busy={Boolean(props.generatingPair)} label={props.isEn ? "Generate Pair Code" : "生成配对码"} testID="rc-pair-generate-btn" onPress={() => props.onGeneratePair?.()} />
            </If>
          </View>
          <If when={Boolean(props.generatedPair)}>
            <View testID="rc-generated-pair-box" class="px-4 py-3 border-b border-border gap-1">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-secondary">{props.isEn ? "Short Code" : "一次性短码"}</Text>
                <Text testID="rc-generated-pair-code" class="text-sm font-mono font-medium text-foreground tabular-nums">{props.generatedPair?.shortCode ?? ""}</Text>
              </View>
              <Text testID="rc-generated-pair-uri" class="text-xs font-mono text-ink-tertiary">{props.generatedPair?.uri ?? ""}</Text>
            </View>
          </If>
          <If when={Boolean(props.pendingSasApproval)}>
            <View testID="rc-sas-approval-box" class="px-4 py-3 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-medium text-foreground">{props.isEn ? `Confirm 6-digit SAS for ${props.pendingSasApproval?.deviceName ?? ""}` : `核对 ${props.pendingSasApproval?.deviceName ?? ""} 的 6 位 SAS 验证码`}</Text>
                <ToneBadge label={props.pendingSasApproval?.state ?? "revealed"} tone={props.pendingSasApproval?.state === "approved" ? "success" : props.pendingSasApproval?.state === "aborted" ? "danger" : "accent"} />
              </View>
              <If when={Boolean(props.pendingSasApproval?.error)}><Text testID="rc-sas-approval-error" class="text-xs text-destructive">{props.pendingSasApproval?.error ?? ""}</Text></If>
              <View class="flex-row items-end gap-2">
                <ToneInput label={props.isEn ? "6-Digit SAS Code" : "6 位 SAS 码"} value={sasCodeInput()} placeholder="123456" testID="rc-sas-code-input" class="w-[160px]" onChange={(v) => sasCodeInput.set(v)} />
                <ToneButton variant="primary" size="sm" busy={Boolean(props.approvingSas)} label={props.isEn ? "Approve Device" : "批准设备"} testID="rc-sas-approve-btn" onPress={() => { const req = props.pendingSasApproval; if (req) props.onApproveSas?.(req.grantId, sasCodeInput().trim(), req.expectedDevicePubkeyB64); }} />
                <If when={Boolean(props.onDismissSas)}>
                  <ToneButton variant="ghost" size="sm" label={props.isEn ? "Dismiss" : "关闭"} testID="rc-sas-dismiss-btn" onPress={() => { sasCodeInput.set(""); props.onDismissSas?.(); }} />
                </If>
              </View>
            </View>
          </If>
        </SettingsGroupCard>
      </If>
      <SettingsGroupCard testID="rc-devices-card">
        <View class="px-4 py-2.5 border-b border-border flex-row items-center justify-between">
          <Text class="text-xs text-ink-secondary">{props.isEn ? "Authorized Devices (Host L1 Authority)" : "已授权设备（宿主 L1 本地权威）"}</Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">{String(props.devices.length)}</Text>
        </View>
        <If when={props.devices.length > 0} else={<View class="px-4 py-3"><Text class="text-xs text-ink-tertiary">{props.isEn ? "No paired remote devices yet." : "暂无已配对的远程设备。"}</Text></View>}>
          <Each of={[...props.devices]} key={(d) => d.id}>
            {(dev, idx) => (
              <View testID={`rc-device-row-${dev().id}`} class={`px-4 py-2.5 flex-row items-center justify-between gap-3 ${idx() < props.devices.length - 1 ? "border-b border-border" : ""}`}>
                <View class="flex-1 min-w-0 gap-1">
                  <View class="flex-row items-center gap-2 flex-wrap">
                    <Text class="text-sm text-foreground">{dev().name}</Text>
                    <ToneBadge
                      label={dev().status === "active" ? (props.isEn ? "Active" : "在线") : dev().status === "logged_out" ? (props.isEn ? "Logged Out (Key Kept)" : "日常登出（保留密钥）") : (props.isEn ? "Revoked" : "已撤权")}
                      tone={dev().status === "active" ? "success" : dev().status === "revoked" ? "danger" : "neutral"}
                    />
                  </View>
                  <View class="flex-row items-center gap-1.5 flex-wrap">
                    <Each of={[...dev().scopes]} key={(sc) => sc}>{(scope) => <ToneBadge label={scope()} tone="neutral" />}</Each>
                    <Text class="text-xs font-mono text-ink-tertiary">{dev().pubkeyFingerprint}</Text>
                  </View>
                </View>
                <View class="flex-row items-center gap-1.5 shrink-0">
                  <ToneButton variant="ghost" size="sm" disabled={dev().status !== "active"} label={props.isEn ? "Daily Logout" : "日常登出"} testID={`rc-device-logout-${dev().id}`} onPress={() => props.onDailyLogout(dev().id)} />
                  <ToneButton variant="ghost" size="sm" disabled={dev().status === "revoked"} label={props.isEn ? "Full Revoke" : "彻底撤权"} testID={`rc-device-revoke-${dev().id}`} onPress={() => props.onFullRevoke(dev().id)} />
                </View>
              </View>
            )}
          </Each>
        </If>
      </SettingsGroupCard>

      <SettingsGroupCard testID="rc-outbound-card">
        <View class="px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
          <Text class="text-xs text-ink-secondary">{props.isEn ? "Outbound Endpoint Inventory" : "外联端点透明清单"}</Text>
          <ToneButton variant="secondary" size="sm" busy={props.runningNetcheck} label={props.isEn ? "Run netcheck" : "运行 netcheck"} testID="rc-netcheck-run-btn" onPress={() => props.onRunNetcheck()} />
        </View>
        <If when={props.outboundEndpoints.length > 0} else={<View testID="rc-outbound-empty" class="px-4 py-3"><Text class="text-xs text-ink-tertiary">{props.isEn ? "0 outbound endpoints — silent local-only posture." : "0 个出站端点 · 当前处于静默本地状态。"}</Text></View>}>
          <Each of={[...props.outboundEndpoints]} key={(ep) => `${ep.driverId}:${ep.host}`}>
            {(ep) => (
              <View class="px-4 py-2 border-b border-border flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2 min-w-0">
                  <ToneBadge label={ep().protocol.toUpperCase()} tone="neutral" />
                  <Text class="text-xs font-mono text-foreground truncate">{ep().host}</Text>
                </View>
                <Text class="text-xs text-ink-tertiary">{ep().purpose}</Text>
              </View>
            )}
          </Each>
        </If>
        <If when={Boolean(props.netcheck)}>
          <View testID="rc-netcheck-card" style={G2} class="px-4 py-3 border-t border-border bg-tint-field/40 gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-1.5">
                <ToneIcon name="activity" size={13} class="tint-ink-secondary" />
                <Text class="text-xs text-foreground">netcheck</Text>
              </View>
              <Text class="text-xs font-mono text-ink-tertiary tabular-nums">{props.netcheck?.checkedAt ?? ""}</Text>
            </View>
            <Text class="text-xs text-ink-secondary">{props.netcheck?.summary ?? ""}</Text>
          </View>
        </If>
      </SettingsGroupCard>

      <ToneDialog
        open={Boolean(props.pendingPairing)}
        role="alertdialog"
        title={props.isEn ? "Confirm Remote Pairing" : "确认远程设备配对"}
        description={props.isEn ? "Verify the host fingerprint and relay domain before authorizing this pairing link." : "自动建连已拦截。请先核对主机指纹与中继域名，再确认授权配对。"}
        onClose={() => props.onPairingDecision(false)}
        footer={
          <>
            <ToneButton variant="ghost" label={props.isEn ? "Reject" : "拒绝"} testID="rc-pairing-reject-btn" onPress={() => props.onPairingDecision(false)} />
            <ToneButton variant="primary" label={props.isEn ? "Confirm Pairing" : "确认配对"} testID="rc-pairing-confirm-btn" onPress={() => props.onPairingDecision(true)} />
          </>
        }
      >
        <If when={Boolean(props.pendingPairing)}>
          <View testID="rc-pairing-dialog-body" class="gap-2 pt-1">
            <View class="flex-row items-center justify-between gap-2"><Text class="text-xs text-ink-secondary">host_id</Text><Text class="text-xs font-mono text-foreground">{props.pendingPairing?.hostId ?? ""}</Text></View>
            <View class="flex-row items-center justify-between gap-2"><Text class="text-xs text-ink-secondary">{props.isEn ? "Host Fingerprint" : "主机指纹"}</Text><Text class="text-xs font-mono text-foreground">{props.pendingPairing?.hostFingerprint ?? ""}</Text></View>
            <View class="flex-row items-center justify-between gap-2"><Text class="text-xs text-ink-secondary">{props.isEn ? "Relay Host" : "中继域名"}</Text><Text class="text-xs font-mono text-foreground">{props.pendingPairing?.relayHost ?? ""}</Text></View>
          </View>
        </If>
      </ToneDialog>
    </View>
  );
}
