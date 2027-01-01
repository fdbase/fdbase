/**
 * CalendarClockDial — Native GPUI 12-hour mechanical watch dial for FDBase Calendar Time Compass.
 * Features concentric dotted orbits, 12 precision ticks with illuminated ember gems on scheduled hours,
 * live hour/minute hands, and a 60-second orbiting satellite photon (auto-paused when backgrounded or Reduce Motion).
 */
import { cleanup, effect, type JSX, lifecycle, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { formatLocalDateKey, pad2 } from "./calendarModel";

const DIAL_SIZE = 196;
const CX = DIAL_SIZE / 2;
const CY = DIAL_SIZE / 2;
const R_ORBIT = 80;
const R_INNER_GUIDE = 40;
const R_TICK_OUT = 70;
const R_TICK_IN_NORMAL = 60;
const R_TICK_IN_CARDINAL = 55;
const R_GEM = 73;

const CLOCK_POSITIONS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

interface OrbitDot {
  key: string;
  x: number;
  y: number;
}

function buildRingDots(radius: number, count: number, prefix: string): OrbitDot[] {
  const dots: OrbitDot[] = [];
  for (let i = 0; i < count; i += 1) {
    const rad = ((i / count) * 360 - 90) * (Math.PI / 180);
    dots.push({
      key: `${prefix}-${i}`,
      x: CX + radius * Math.cos(rad),
      y: CY + radius * Math.sin(rad),
    });
  }
  return dots;
}

const OUTER_ORBIT_DOTS = buildRingDots(R_ORBIT, 48, "outer");
const INNER_GUIDE_DOTS = buildRingDots(R_INNER_GUIDE, 24, "inner");

export interface CalendarClockDialProps {
  selectedDateKey: () => string;
  hourlyMap: () => Map<string, number>;
  onSelectHour?: (hour: number) => void;
  onHoverTip?: (tip: string | null) => void;
  onPressDial?: () => void;
}

export function CalendarClockDial(props: CalendarClockDialProps): JSX.Element {
  const now = signal<Date>(new Date());
  const hoveredPos = signal<number | null>(null);

  const isToday = () => props.selectedDateKey() === formatLocalDateKey(now());

  effect(() => {
    const viewingToday = isToday();
    const bg = lifecycle() === "background";
    if (!viewingToday || bg) return;
    const intervalMs = reduceMotion() ? 15_000 : 1_000;
    const timer = setInterval(() => {
      now.set(new Date());
    }, intervalMs);
    cleanup(() => clearInterval(timer));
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

  // Hour & Minute angles in degrees (0 deg = 12 o'clock / top, clockwise)
  const hourAngleDeg = () => {
    if (isToday()) {
      const d = now();
      return (((d.getHours() % 12) + d.getMinutes() / 60) / 12) * 360;
    }
    const last = lastActiveHour();
    return last !== null ? ((last % 12) / 12) * 360 : 0;
  };

  const minuteAngleDeg = () => {
    if (!isToday()) return 0;
    const d = now();
    return ((d.getMinutes() + d.getSeconds() / 60) / 60) * 360;
  };

  const photonAngleDeg = () => {
    if (isToday()) {
      const d = now();
      return ((d.getSeconds() + d.getMilliseconds() / 1000) / 60) * 360;
    }
    const last = lastActiveHour();
    return last !== null ? ((last % 12) / 12) * 360 : null;
  };

  const photonCoords = () => {
    const deg = photonAngleDeg();
    if (deg === null) return null;
    const rad = ((deg - 90) * Math.PI) / 180;
    return {
      x: CX + R_ORBIT * Math.cos(rad),
      y: CY + R_ORBIT * Math.sin(rad),
    };
  };

  const handlePositionHover = (pos: number | null) => {
    hoveredPos.set(pos);
    if (pos === null) {
      props.onHoverTip?.(null);
      return;
    }
    const am = countAtHour(pos);
    const pm = countAtHour(pos + 12);
    const total = am + pm;
    const dateKey = props.selectedDateKey();
    if (total > 0) {
      const parts: string[] = [];
      if (am > 0) parts.push(`${pad2(pos)}:00 (${am})`);
      if (pm > 0) parts.push(`${pad2(pos + 12)}:00 (${pm})`);
      props.onHoverTip?.(`${dateKey} · ${parts.join(" / ")}`);
    } else {
      const label = pos === 0 ? "12:00 / 00:00" : `${pos}:00`;
      props.onHoverTip?.(`${dateKey} ${label} · ${t("calendar.compass.noEvents")}`);
    }
  };

  return (
    <View testID="cal-clock-dial" class="items-center justify-center py-1">
      <Button
        testID="cal-clock-dial-btn"
        accessibilityLabel={props.selectedDateKey()}
        onPress={() => props.onPressDial?.()}
        style={{ width: DIAL_SIZE, height: DIAL_SIZE }}
        class="relative rounded-xl"
      >
        {/* Inner concentric dotted guide ring */}
        {INNER_GUIDE_DOTS.map((dot) => (
          <View
            style={{
              position: "absolute",
              left: dot.x - 1,
              top: dot.y - 1,
              width: 2,
              height: 2,
              borderRadius: 1,
            }}
            class="bg-foreground/25"
          />
        ))}

        {/* Outer celestial dotted orbit track */}
        {OUTER_ORBIT_DOTS.map((dot) => (
          <View
            style={{
              position: "absolute",
              left: dot.x - 1,
              top: dot.y - 1,
              width: 2,
              height: 2,
              borderRadius: 1,
            }}
            class="bg-foreground/35"
          />
        ))}

        {/* 12 precision ticks + active hour illuminated ember gems */}
        {CLOCK_POSITIONS.map((pos) => {
          const isCardinal = pos % 3 === 0;
          const deg = (pos / 12) * 360;
          const rad = ((deg - 90) * Math.PI) / 180;
          const tickLen = isCardinal
            ? R_TICK_OUT - R_TICK_IN_CARDINAL
            : R_TICK_OUT - R_TICK_IN_NORMAL;
          const tickMidR = R_TICK_OUT - tickLen / 2;
          const tickW = () => {
            const active = countAtHour(pos) + countAtHour(pos + 12) > 0;
            if (hoveredPos() === pos) return 3.5;
            if (active) return 3;
            return isCardinal ? 2.5 : 1.6;
          };
          const tickCx = CX + tickMidR * Math.cos(rad);
          const tickCy = CY + tickMidR * Math.sin(rad);
          const gemX = CX + R_GEM * Math.cos(rad);
          const gemY = CY + R_GEM * Math.sin(rad);

          const isActive = () => countAtHour(pos) + countAtHour(pos + 12) > 0;

          return (
            <View style={{ position: "absolute", left: 0, top: 0 }}>
              <View
                style={{
                  position: "absolute",
                  left: tickCx - tickW() / 2,
                  top: tickCy - tickLen / 2,
                  width: tickW(),
                  height: tickLen,
                  borderRadius: 2,
                  rotate: `${deg}deg`,
                }}
                class={
                  isActive() || hoveredPos() === pos
                    ? "bg-dot-failed"
                    : isCardinal
                      ? "bg-foreground/75"
                      : "bg-foreground/35"
                }
              />

              <If when={isActive()}>
                <View
                  style={{
                    position: "absolute",
                    left: gemX - 3.5,
                    top: gemY - 3.5,
                    width: 7,
                    height: 7,
                    borderRadius: 3.5,
                  }}
                  class="bg-dot-failed items-center justify-center"
                >
                  <View
                    style={{ width: 2.5, height: 2.5, borderRadius: 1.25 }}
                    class="bg-primary-foreground"
                  />
                </View>
              </If>

              {/* Generous invisible hit zone per hour */}
              <Button
                accessibilityLabel={`${pos === 0 ? 12 : pos}:00`}
                onMouseEnter={() => handlePositionHover(pos)}
                onMouseLeave={() => handlePositionHover(null)}
                onPress={() => props.onSelectHour?.(pos === 0 ? 12 : pos)}
                style={{
                  position: "absolute",
                  left: tickCx - 10,
                  top: tickCy - 10,
                  width: 20,
                  height: 20,
                  borderRadius: 10,
                }}
                class="bg-transparent"
              />
            </View>
          );
        })}

        {/* Cardinal clock numerals (12, 3, 6, 9) */}
        <View
          style={{ position: "absolute", left: CX - 14, top: 1, width: 28 }}
          class="items-center"
        >
          <Text class="text-[11px] font-semibold text-foreground/85 tabular-nums">12</Text>
        </View>
        <View
          style={{ position: "absolute", left: DIAL_SIZE - 16, top: CY - 8, width: 16 }}
          class="items-center"
        >
          <Text class="text-[11px] font-semibold text-foreground/85 tabular-nums">3</Text>
        </View>
        <View
          style={{ position: "absolute", left: CX - 10, top: DIAL_SIZE - 16, width: 20 }}
          class="items-center"
        >
          <Text class="text-[11px] font-semibold text-foreground/85 tabular-nums">6</Text>
        </View>
        <View
          style={{ position: "absolute", left: 1, top: CY - 8, width: 16 }}
          class="items-center"
        >
          <Text class="text-[11px] font-semibold text-foreground/85 tabular-nums">9</Text>
        </View>

        {/* Hour hand (rotates around dial center via symmetrical container) */}
        <View
          style={{
            position: "absolute",
            left: CX - 2,
            top: CY - 32,
            width: 4,
            height: 64,
            rotate: `${hourAngleDeg()}deg`,
          }}
        >
          <View
            style={{ width: 3.2, height: 34, borderRadius: 2, marginLeft: 0.4 }}
            class={isToday() ? "bg-foreground" : "bg-ink-tertiary"}
          />
        </View>

        {/* Minute hand */}
        <View
          style={{
            position: "absolute",
            left: CX - 1.5,
            top: CY - 46,
            width: 3,
            height: 92,
            rotate: `${minuteAngleDeg()}deg`,
          }}
        >
          <View
            style={{ width: 2, height: 48, borderRadius: 1.5, marginLeft: 0.5 }}
            class={isToday() ? "bg-foreground/85" : "bg-ink-tertiary"}
          />
        </View>

        {/* Center pinion cap */}
        <View
          style={{
            position: "absolute",
            left: CX - 4,
            top: CY - 4,
            width: 8,
            height: 8,
            borderRadius: 4,
          }}
          class="bg-foreground items-center justify-center"
        >
          <View
            style={{ width: 3, height: 3, borderRadius: 1.5 }}
            class="bg-background"
          />
        </View>

        {/* Orbital satellite photon (60-second live orbit on today, docked on active days) */}
        <If when={photonCoords() !== null}>
          <View
            testID="cal-clock-photon"
            style={{
              position: "absolute",
              left: (photonCoords()?.x ?? CX) - 4,
              top: (photonCoords()?.y ?? CY) - 4,
              width: 8,
              height: 8,
              borderRadius: 4,
            }}
            class="bg-dot-failed items-center justify-center"
          >
            <View
              style={{ width: 3, height: 3, borderRadius: 1.5 }}
              class="bg-primary-foreground"
            />
          </View>
        </If>
      </Button>
    </View>
  );
}
