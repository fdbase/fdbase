/**
 * CalendarClockDial — Native GPUI 12-hour Astronomical Mechanical Watch Dial for FDBase Calendar.
 * Faithfully mirrors FlareMo's `DayHorizonPureView` horology geometry & continuous motion:
 * - Concentric dashed inner guide + 60-dot outer celestial orbit track
 * - 12 bold precision ticks with illuminated ember gems and hover signal-ring pulse
 * - Live hour/minute hands with smooth continuous minute sweep & center pinion cap
 * - GPU-driven 60s continuous linear satellite photon orbit (`createMotion` @ 60Hz) with
 *   subtle signal-ring pulse halo, auto-resynced on foreground return and paused in background / Reduce Motion
 * - Docked photon at last active hour when inspecting historical days
 */
import {
  cleanup,
  createMotion,
  effect,
  type JSX,
  lifecycle,
  reduceMotion,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { isWindowActiveForMotion, MOTION } from "../../ui";
import {
  CLOCK_TICKS,
  CX,
  CY,
  DIAL_SIZE,
  HOUR_HAND_LEN,
  INNER_GUIDE_DOTS,
  MINUTE_HAND_LEN,
  OUTER_ORBIT_DOTS,
  R_ORBIT,
  readExactHourDeg,
  readExactMinuteDeg,
  readExactSecondDeg,
  SATELLITE_WAKE_PARTICLES,
  SECOND_TAIL_LEN,
} from "./calendarClockGeometry";
import { formatLocalDateKey, pad2 } from "./calendarModel";

export interface CalendarClockDialProps {
  selectedDateKey: () => string;
  hourlyMap: () => Map<string, number>;
  onSelectHour?: (hour: number) => void;
  onHoverTip?: (tip: string | null) => void;
  onPressDial?: () => void;
}

export function CalendarClockDial(props: CalendarClockDialProps): JSX.Element {
  const initialDate = new Date();
  const now = signal<Date>(initialDate);
  const todayKey = signal<string>(formatLocalDateKey(initialDate));
  const hoveredPos = signal<number | null>(null);

  const dialEnterMotion = createMotion();
  const orbitMotion = createMotion();
  const minuteSweepMotion = createMotion();
  const photonPulseMotion = createMotion();
  const hoverRingMotion = createMotion();

  const isToday = () => props.selectedDateKey() === todayKey();
  const isLiveMotionActive = () =>
    isToday() && lifecycle() !== "background" && isWindowActiveForMotion() && !reduceMotion();

  // Entrance zoom matching FlareMo's `flaremo-horizon-zoom`
  effect(() => {
    void props.selectedDateKey();
    if (reduceMotion()) {
      dialEnterMotion.stop();
      return;
    }
    void dialEnterMotion.play({
      keyframes: { opacity: [0, 1], scale: [0.94, 1] },
      duration: 240,
      easing: [0.22, 1, 0.36, 1],
    });
  });

  // Live continuous GPU 60s satellite orbit + 3600s minute hand sweep + photon signal pulse
  effect(() => {
    const viewingToday = isToday();
    const active = lifecycle() !== "background" && isWindowActiveForMotion();
    const reduced = reduceMotion();

    if (!viewingToday || !active) {
      orbitMotion.stop();
      minuteSweepMotion.stop();
      photonPulseMotion.stop();
      return;
    }

    if (reduced) {
      orbitMotion.stop();
      minuteSweepMotion.stop();
      photonPulseMotion.stop();
      const slowTimer = setInterval(() => {
        const d = new Date();
        now.set(d);
        const k = formatLocalDateKey(d);
        if (k !== todayKey()) todayKey.set(k);
      }, 15_000);
      cleanup(() => clearInterval(slowTimer));
      return;
    }

    const syncNow = new Date();
    const startSecDeg = readExactSecondDeg(syncNow);
    const startMinDeg = readExactMinuteDeg(syncNow);

    void orbitMotion.play({
      keyframes: { rotate: [startSecDeg, startSecDeg + 360] },
      duration: 60_000,
      easing: "linear",
      iterations: "infinite",
      frameRate: 60,
    });

    void minuteSweepMotion.play({
      keyframes: { rotate: [startMinDeg, startMinDeg + 360] },
      duration: 3_600_000,
      easing: "linear",
      iterations: "infinite",
      frameRate: 2,
    });

    void photonPulseMotion.play({
      keyframes: { scale: [1, 2.05], opacity: [0.52, 0] },
      duration: 1_800,
      easing: [0.22, 1, 0.36, 1],
      iterations: "infinite",
      frameRate: 30,
    });

    const hourSyncTimer = setInterval(() => {
      const d = new Date();
      now.set(d);
      const k = formatLocalDateKey(d);
      if (k !== todayKey()) todayKey.set(k);
    }, 30_000);

    cleanup(() => {
      clearInterval(hourSyncTimer);
      orbitMotion.stop();
      minuteSweepMotion.stop();
      photonPulseMotion.stop();
    });
  });

  // Hover signal-ring pulse on active illuminated hour gems
  effect(() => {
    const pos = hoveredPos();
    if (pos !== null && !reduceMotion() && isWindowActiveForMotion()) {
      void hoverRingMotion.play({
        keyframes: { scale: [1, 1.9], opacity: [0.65, 0] },
        duration: 1_400,
        easing: [0.22, 1, 0.36, 1],
        iterations: "infinite",
        frameRate: 30,
      });
    } else {
      hoverRingMotion.stop();
    }
  });

  cleanup(() => {
    dialEnterMotion.stop();
    orbitMotion.stop();
    minuteSweepMotion.stop();
    photonPulseMotion.stop();
    hoverRingMotion.stop();
  });

  const countAtHour = (hour: number): number =>
    props.hourlyMap().get(`${props.selectedDateKey()}_${hour}`) ?? 0;

  const lastActiveHour = (): number | null => {
    if (isToday()) return null;
    for (let h = 23; h >= 0; h -= 1) {
      if (countAtHour(h) > 0) return h;
    }
    return null;
  };

  const hourAngleDeg = () => {
    if (isToday()) return readExactHourDeg(now());
    const last = lastActiveHour();
    return last !== null ? ((last % 12) / 12) * 360 : 0;
  };

  const staticMinuteDeg = () => (isToday() && !isLiveMotionActive() ? readExactMinuteDeg(now()) : 0);

  const staticPhotonDeg = () => {
    if (isToday()) return isLiveMotionActive() ? 0 : readExactSecondDeg(now());
    const last = lastActiveHour();
    return last !== null ? ((last % 12) / 12) * 360 : null;
  };

  const handlePositionHover = (pos: number | null) => {
    hoveredPos.set(pos);
    if (pos === null) {
      props.onHoverTip?.(null);
      return;
    }
    const am = countAtHour(pos);
    const pm = countAtHour(pos + 12);
    const dateKey = props.selectedDateKey();
    if (am + pm > 0) {
      const parts: string[] = [];
      if (am > 0) parts.push(`${pad2(pos)}:00 (${am})`);
      if (pm > 0) parts.push(`${pad2(pos + 12)}:00 (${pm})`);
      props.onHoverTip?.(`${dateKey} · ${parts.join(" / ")}`);
    } else {
      const label = pos === 0 ? "12:00 / 00:00" : `${pos}:00`;
      props.onHoverTip?.(`${dateKey} ${label} · ${t("calendar.compass.noEvents")}`);
    }
  };

  const pivotLayer = { position: "absolute", left: 0, top: 0, width: DIAL_SIZE, height: DIAL_SIZE } as const;

  return (
    <View testID="cal-clock-dial" style={dialEnterMotion.style} class="items-center justify-center">
      <Button
        testID="cal-clock-dial-btn"
        accessibilityLabel={props.selectedDateKey()}
        onPress={() => props.onPressDial?.()}
        style={{ width: DIAL_SIZE, height: DIAL_SIZE }}
        class="relative rounded-xl"
      >
        {/* 1. Inner concentric dotted guide ring */}
        {INNER_GUIDE_DOTS.map((dot) => (
          <View
            style={{ position: "absolute", left: dot.x - 0.85, top: dot.y - 0.85, width: 1.7, height: 1.7, borderRadius: 0.85 }}
            class="bg-foreground/25"
          />
        ))}

        {/* 2. Outer celestial 60-point dotted orbit track */}
        {OUTER_ORBIT_DOTS.map((dot) => {
          const size = dot.isQuarter ? 2.2 : 1.7;
          return (
            <View
              style={{ position: "absolute", left: dot.x - size / 2, top: dot.y - size / 2, width: size, height: size, borderRadius: size / 2 }}
              class={dot.isQuarter ? "bg-foreground/50" : "bg-foreground/35"}
            />
          );
        })}

        {/* 3. 12 precision ticks + illuminated ember gems + hover pulse ring */}
        {CLOCK_TICKS.map((tk) => {
          const isActive = () => countAtHour(tk.pos) + countAtHour(tk.pos + 12) > 0;
          const isHovered = () => hoveredPos() === tk.pos;
          const tickW = () => (isHovered() ? 3.8 : isActive() ? 3.3 : tk.isCardinal ? 2.6 : 1.7);
          const gemSize = () => (isHovered() ? 8 : 6.4);

          return (
            <View style={{ position: "absolute", left: 0, top: 0 }}>
              <View
                style={{
                  ...MOTION.hover,
                  position: "absolute",
                  left: tk.tickCx - tickW() / 2,
                  top: tk.tickCy - tk.tickLen / 2,
                  width: tickW(),
                  height: tk.tickLen,
                  borderRadius: 2,
                  transform: [{ rotate: `${tk.deg}deg` }],
                }}
                class={
                  isActive() || isHovered()
                    ? "bg-primary"
                    : tk.isCardinal
                      ? "bg-foreground/80"
                      : "bg-foreground/38"
                }
              />

              <If when={isActive() && isHovered()}>
                <View
                  style={{ position: "absolute", left: tk.gemX - 5, top: tk.gemY - 5, width: 10, height: 10, borderRadius: 5, ...hoverRingMotion.style }}
                  class="border border-primary"
                />
              </If>

              <If when={isActive()}>
                <View
                  style={{
                    ...MOTION.hover,
                    position: "absolute",
                    left: tk.gemX - gemSize() / 2,
                    top: tk.gemY - gemSize() / 2,
                    width: gemSize(),
                    height: gemSize(),
                    borderRadius: gemSize() / 2,
                  }}
                  class="bg-primary items-center justify-center"
                >
                  <View style={{ width: 2.4, height: 2.4, borderRadius: 1.2 }} class="bg-primary-foreground" />
                </View>
              </If>

              <Button
                accessibilityLabel={`${tk.pos === 0 ? 12 : tk.pos}:00`}
                onMouseEnter={() => handlePositionHover(tk.pos)}
                onMouseLeave={() => handlePositionHover(null)}
                onPress={() => props.onSelectHour?.(tk.pos === 0 ? 12 : tk.pos)}
                style={{ position: "absolute", left: tk.tickCx - 11, top: tk.tickCy - 11, width: 22, height: 22, borderRadius: 11 }}
                class="bg-transparent"
              />
            </View>
          );
        })}

        {/* 4. Cardinal clock typography (12, 3, 6, 9) */}
        <View style={{ position: "absolute", left: CX - 14, top: 1, width: 28 }} class="items-center">
          <Text class="text-xs font-semibold text-foreground/85 tabular-nums">12</Text>
        </View>
        <View style={{ position: "absolute", left: DIAL_SIZE - 16, top: CY - 8, width: 16 }} class="items-center">
          <Text class="text-xs font-semibold text-foreground/85 tabular-nums">3</Text>
        </View>
        <View style={{ position: "absolute", left: CX - 10, top: DIAL_SIZE - 16, width: 20 }} class="items-center">
          <Text class="text-xs font-semibold text-foreground/85 tabular-nums">6</Text>
        </View>
        <View style={{ position: "absolute", left: 1, top: CY - 8, width: 16 }} class="items-center">
          <Text class="text-xs font-semibold text-foreground/85 tabular-nums">9</Text>
        </View>

        {/* 5. Classic Analog Clock Hands + Center Pinion Cap */}
        <View style={{ ...pivotLayer, transform: [{ rotate: `${hourAngleDeg()}deg` }] }}>
          <View
            style={{ position: "absolute", left: CX - 1.6, top: CY - HOUR_HAND_LEN, width: 3.2, height: HOUR_HAND_LEN + 4, borderRadius: 1.6 }}
            class={isToday() ? "bg-foreground" : "bg-ink-tertiary"}
          />
        </View>

        <View style={{ ...pivotLayer, transform: [{ rotate: `${staticMinuteDeg()}deg` }] }}>
          <View style={{ ...pivotLayer, ...minuteSweepMotion.style }}>
            <View
              style={{ position: "absolute", left: CX - 1, top: CY - MINUTE_HAND_LEN, width: 2, height: MINUTE_HAND_LEN + 6, borderRadius: 1 }}
              class={isToday() ? "bg-foreground/90" : "bg-ink-tertiary"}
            />
          </View>
        </View>

        <View
          style={{ position: "absolute", left: CX - 3.8, top: CY - 3.8, width: 7.6, height: 7.6, borderRadius: 3.8 }}
          class="bg-foreground items-center justify-center"
        >
          <View style={{ width: 2.6, height: 2.6, borderRadius: 1.3 }} class="bg-surface" />
        </View>

        {/* 6. Sweep Second Hand + Orbital Satellite Photon & Stardust Wake — 60s continuous GPU linear orbit */}
        <If when={isToday()}>
          <View testID="cal-clock-photon-orbit" style={{ ...pivotLayer, transform: [{ rotate: `${staticPhotonDeg() ?? 0}deg` }] }}>
            <View style={{ ...pivotLayer, ...orbitMotion.style }}>
              {/* 3 tapering stardust wake particles trailing behind the satellite along the outer orbit */}
              {SATELLITE_WAKE_PARTICLES.map((p) => (
                <View
                  style={{
                    position: "absolute",
                    left: p.x - p.size / 2,
                    top: p.y - p.size / 2,
                    width: p.size,
                    height: p.size,
                    borderRadius: p.size / 2,
                  }}
                  class={p.opacityClass}
                />
              ))}
              {/* Slender ember sweep second hand with counterweight tail through dial center */}
              <View
                testID="cal-clock-second-hand"
                style={{
                  position: "absolute",
                  left: CX - 0.6,
                  top: CY - R_ORBIT,
                  width: 1.2,
                  height: R_ORBIT + SECOND_TAIL_LEN,
                  borderRadius: 0.6,
                }}
                class="bg-dot-failed"
              />
              {/* Soft signal-ring halo pulsing around the orbital photon */}
              <View
                style={{ position: "absolute", left: CX - 5, top: CY - R_ORBIT - 5, width: 10, height: 10, borderRadius: 5, ...photonPulseMotion.style }}
                class="bg-primary/45"
              />
              {/* Core ember satellite photon at second-hand tip */}
              <View
                testID="cal-clock-photon"
                style={{ position: "absolute", left: CX - 3.6, top: CY - R_ORBIT - 3.6, width: 7.2, height: 7.2, borderRadius: 3.6 }}
                class="bg-primary items-center justify-center"
              >
                <View style={{ width: 2.6, height: 2.6, borderRadius: 1.3 }} class="bg-primary-foreground" />
              </View>
              {/* Ember second-hand center pinion cap */}
              <View
                style={{ position: "absolute", left: CX - 2.2, top: CY - 2.2, width: 4.4, height: 4.4, borderRadius: 2.2 }}
                class="bg-dot-failed items-center justify-center"
              >
                <View style={{ width: 1.6, height: 1.6, borderRadius: 0.8 }} class="bg-primary-foreground" />
              </View>
            </View>
          </View>
        </If>

        {/* Docked Second Hand & Satellite Photon for historical days */}
        <If when={!isToday() && staticPhotonDeg() !== null}>
          <View style={{ ...pivotLayer, transform: [{ rotate: `${staticPhotonDeg() ?? 0}deg` }] }}>
            <View
              testID="cal-clock-second-hand"
              style={{
                position: "absolute",
                left: CX - 0.55,
                top: CY - R_ORBIT,
                width: 1.1,
                height: R_ORBIT + SECOND_TAIL_LEN - 4,
                borderRadius: 0.55,
              }}
              class="bg-dot-failed/45"
            />
            <View
              testID="cal-clock-photon"
              style={{ position: "absolute", left: CX - 3.1, top: CY - R_ORBIT - 3.1, width: 6.2, height: 6.2, borderRadius: 3.1 }}
              class="bg-primary items-center justify-center"
            >
              <View style={{ width: 2.2, height: 2.2, borderRadius: 1.1 }} class="bg-primary-foreground" />
            </View>
          </View>
        </If>
      </Button>
    </View>
  );
}
