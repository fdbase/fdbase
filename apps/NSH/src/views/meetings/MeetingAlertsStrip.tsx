import { type JSX, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { ToneButton, ToneIcon } from "../../ui";

export interface DetectedMeetingAlert {
  appName: string;
  processId: number;
  bundleOrExe: string;
}

export interface MeetingAlertsStripProps {
  complianceText: () => string;
  detectedMeeting: () => DetectedMeetingAlert | null;
  tccWarning: () => boolean;
  tapFallbackReason: () => string | null;
  captureError: () => string | null;
  onStartDetected: () => void;
  onDismissDetected: () => void;
  onDismissTcc: () => void;
  onDismissTapFallback: () => void;
  onDismissError: () => void;
}

export function MeetingAlertsStrip(props: MeetingAlertsStripProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  return (
    <View class="gap-3">
      {/* PIPL Compliance Notice Banner */}
      <View
        testID="meetings-pipl-banner"
        class="flex-row items-center gap-2.5 rounded-[12px] bg-cobalt/10 border border-cobalt/25 px-3.5 py-2.5"
      >
        <ToneIcon name="shield" size={16} class="tint-cobalt shrink-0" />
        <Text class="flex-1 text-xs text-foreground">{props.complianceText()}</Text>
      </View>

      {/* Non-intrusive Tencent Meeting Detection Banner (Manual Start ONLY — NEVER Auto-Records) */}
      <If when={props.detectedMeeting() !== null}>
        <View
          testID="meetings-detected-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-cobalt/12 border border-cobalt/35 px-3.5 py-2.5"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-xs font-semibold text-foreground">
              {isZh()
                ? `检测到正在进行中的 ${props.detectedMeeting()!.appName}（绝不自动偷录）`
                : `Active ${props.detectedMeeting()!.appName} session detected (never auto-records)`}
            </Text>
            <Text class="text-xs text-ink-secondary">
              {isZh()
                ? "确认已告知参会人后，可手动点击右侧按钮以合规双轨模式立即开录。"
                : "After informing participants, click to explicitly start compliant dual-track recording."}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <ToneButton
              testID="meetings-detected-start-btn"
              variant="primary"
              size="sm"
              label={isZh() ? "立即开录" : "Start Recording"}
              onPress={props.onStartDetected}
            />
            <ToneButton
              testID="meetings-detected-dismiss-btn"
              variant="ghost"
              size="sm"
              label={isZh() ? "忽略" : "Dismiss"}
              onPress={props.onDismissDetected}
            />
          </View>
        </View>
      </If>

      {/* macOS TCC Permission Suspected Alert */}
      <If when={props.tccWarning()}>
        <View
          testID="meetings-tcc-warning"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-warning/15 border border-warning/35 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {isZh()
              ? "检测到持续静音：可能缺少 macOS 麦克风或「系统音频录制」权限，请在 系统设置 -> 隐私与安全性 中授权 FDBase。"
              : "Continuous silence detected: macOS Microphone or System Audio Recording permission may be missing in System Settings -> Privacy & Security."}
          </Text>
          <ToneButton
            testID="meetings-tcc-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "知道了" : "Dismiss"}
            onPress={props.onDismissTcc}
          />
        </View>
      </If>

      {/* Dual-Track CoreAudio Tap Fallback Notice */}
      <If when={Boolean(props.tapFallbackReason())}>
        <View
          testID="meetings-tap-fallback-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-warning/10 border border-warning/30 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {isZh()
              ? `系统音频采集不可用（${props.tapFallbackReason()}），已自动回退至单麦克风录音模式。`
              : `System audio tap unavailable (${props.tapFallbackReason()}); automatically fell back to mic-only capture.`}
          </Text>
          <ToneButton
            testID="meetings-tap-fallback-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "关闭" : "Dismiss"}
            onPress={props.onDismissTapFallback}
          />
        </View>
      </If>

      {/* Quota Cap or Runtime Capture Error Banner */}
      <If when={Boolean(props.captureError())}>
        <View
          testID="meetings-error-banner"
          class="flex-row items-center justify-between gap-3 rounded-[12px] bg-destructive/10 border border-destructive/30 px-3.5 py-2.5"
        >
          <Text class="flex-1 text-xs text-foreground">
            {props.captureError()!.toLowerCase().includes("quota")
              ? isZh()
                ? `本机离线音频配额已满：${props.captureError()}。请先上传或清理离线队列后再继续录音。`
                : `Local audio spool quota reached: ${props.captureError()}. Upload or clear spool items first.`
              : props.captureError()!}
          </Text>
          <ToneButton
            testID="meetings-error-dismiss-btn"
            variant="ghost"
            size="sm"
            label={isZh() ? "关闭" : "Dismiss"}
            onPress={props.onDismissError}
          />
        </View>
      </If>
    </View>
  );
}
