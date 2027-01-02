/**
 * MeetingAlertsStrip — Strictly on-demand contextual strips above the meeting canvas.
 * Zero idle clutter: PIPL explicit banner only appears while actively recording in explicit_banner
 * mode; meeting detection, TCC permission, tap fallback, and quota errors only render when triggered.
 */
import { type JSX, Text, View } from "nsh";
import { ToneButton, ToneIcon } from "../../ui";
import { resolvedLocale } from "../../lib/i18n";
import type { ConsentMode } from "./meetingsBridge";

export interface DetectedMeetingAlert {
  appName: string;
  processId: number;
  bundleOrExe: string;
}

export interface MeetingAlertsStripProps {
  recording: () => boolean;
  consentMode: () => ConsentMode;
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
  const showPiplRecordingBanner = () =>
    props.recording() && props.consentMode() === "explicit_banner";
  const hasAny = () =>
    showPiplRecordingBanner() ||
    props.detectedMeeting() !== null ||
    props.tccWarning() ||
    Boolean(props.tapFallbackReason()) ||
    Boolean(props.captureError());

  return (
    <If when={hasAny()}>
      <View class="px-6 pt-3 gap-2 shrink-0">
        {/* PIPL Explicit Notice Banner — only while recording in explicit_banner mode */}
        <If when={showPiplRecordingBanner()}>
          <View
            testID="meetings-pipl-banner"
            class="flex-row items-center gap-2 rounded-[10px] bg-cobalt/10 border border-cobalt/25 px-3 py-2"
          >
            <ToneIcon name="shield" size={14} class="tint-cobalt shrink-0" />
            <Text class="flex-1 text-base text-foreground">{props.complianceText()}</Text>
          </View>
        </If>

        {/* Non-intrusive Meeting Detection Banner (Manual Start ONLY — NEVER Auto-Records) */}
        <If when={props.detectedMeeting() !== null}>
          <View
            testID="meetings-detected-banner"
            class="flex-row items-center justify-between gap-3 rounded-[10px] bg-cobalt/12 border border-cobalt/35 px-3.5 py-2"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-semibold text-foreground">
                {isZh()
                  ? `检测到正在进行中的 ${props.detectedMeeting()!.appName}（绝不自动偷录）`
                  : `Active ${props.detectedMeeting()!.appName} session detected (never auto-records)`}
              </Text>
              <Text class="text-sm text-ink-secondary">
                {isZh()
                  ? "确认已告知参会人后，可手动点击以合规双轨模式开录。"
                  : "After informing participants, click to start compliant dual-track recording."}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <ToneButton
                testID="meetings-detected-start-btn"
                variant="primary"
                size="sm"
                label={isZh() ? "立即开录" : "Start"}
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
            class="flex-row items-center justify-between gap-3 rounded-[10px] bg-warning/15 border border-warning/35 px-3.5 py-2"
          >
            <Text class="flex-1 text-base text-foreground">
              {isZh()
                ? "检测到持续静音：可能缺少 macOS 麦克风或「系统音频录制」权限，请在 系统设置 → 隐私与安全性 中授权 FDBase。"
                : "Continuous silence detected: check macOS Microphone / System Audio Recording permission in System Settings."}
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
            class="flex-row items-center justify-between gap-3 rounded-[10px] bg-warning/10 border border-warning/30 px-3.5 py-2"
          >
            <Text class="flex-1 text-base text-foreground">
              {isZh()
                ? `系统音频采集不可用（${props.tapFallbackReason()}），已自动回退至单麦克风模式。`
                : `System audio tap unavailable (${props.tapFallbackReason()}); fell back to mic-only capture.`}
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
            class="flex-row items-center justify-between gap-3 rounded-[10px] bg-destructive/10 border border-destructive/30 px-3.5 py-2"
          >
            <Text class="flex-1 text-base text-foreground">
              {props.captureError()!.toLowerCase().includes("quota")
                ? isZh()
                  ? `本机离线音频配额已满：${props.captureError()}。请先在左下角队列中上传或清理。`
                  : `Local audio spool quota reached: ${props.captureError()}. Upload or clear queued items first.`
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
    </If>
  );
}
