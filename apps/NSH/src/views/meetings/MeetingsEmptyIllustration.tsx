/**
 * MeetingsEmptyIllustration — Theme-aware animated empty-state illustration for Meetings.
 * Swaps between Nano Banana light/dark transparent Retina PNGs automatically via `colorScheme()`
 * and drives a restrained 30Hz floating + breathing-shadow + ambient-halo motion loop that pauses
 * when the window loses focus or `reduceMotion()` is enabled.
 */
import { cleanup, colorScheme, createMotion, effect, Image, type JSX, reduceMotion, View } from "nsh";
import emptyDark from "../../../assets/illustrations/meetings-empty-dark.png";
import emptyLight from "../../../assets/illustrations/meetings-empty-light.png";
import { isWindowActiveForMotion } from "../../ui";

export interface MeetingsEmptyIllustrationProps {
  size?: number;
  testID?: string;
}

export function MeetingsEmptyIllustration(props: MeetingsEmptyIllustrationProps): JSX.Element {
  const size = () => props.size ?? 136;
  const floatMotion = createMotion();
  const shadowMotion = createMotion();
  const haloMotion = createMotion();

  effect(() => {
    if (!reduceMotion() && isWindowActiveForMotion()) {
      void floatMotion.play({
        keyframes: {
          translateY: [0, -6, 0],
          rotate: [-0.8, 0.8, -0.8],
          scale: [1, 1.018, 1],
        },
        duration: 3400,
        easing: "easeInOut",
        iterations: "infinite",
        frameRate: 30,
      });
      void shadowMotion.play({
        keyframes: {
          scale: [1, 0.84, 1],
          opacity: [0.2, 0.09, 0.2],
        },
        duration: 3400,
        easing: "easeInOut",
        iterations: "infinite",
        frameRate: 30,
      });
      void haloMotion.play({
        keyframes: {
          opacity: [0.25, 0.55, 0.25],
          scale: [0.96, 1.04, 0.96],
        },
        duration: 4200,
        easing: "easeInOut",
        iterations: "infinite",
        frameRate: 30,
      });
    } else {
      floatMotion.stop();
      shadowMotion.stop();
      haloMotion.stop();
    }
  });

  cleanup(() => {
    floatMotion.stop();
    shadowMotion.stop();
    haloMotion.stop();
  });

  return (
    <View
      testID={props.testID ?? "meetings-empty-illustration"}
      class="items-center justify-center"
    >
      <View
        style={{ width: size(), height: size() }}
        class="items-center justify-center relative"
      >
        {/* Subtle ambient halo behind the floating calendar */}
        <View
          style={{
            width: Math.round(size() * 0.72),
            height: Math.round(size() * 0.72),
            ...haloMotion.style,
          }}
          class="absolute rounded-full bg-cobalt/10"
        />

        {/* Floating Nano Banana illustration (light / dark transparent Retina PNG) */}
        <View style={floatMotion.style} class="items-center justify-center">
          <Image
            src={colorScheme() === "dark" ? emptyDark : emptyLight}
            style={{ width: size(), height: size() }}
          />
        </View>
      </View>

      {/* Breathing soft ground shadow synced inversely with float height */}
      <View
        style={{
          width: Math.round(size() * 0.46),
          height: 6,
          ...shadowMotion.style,
        }}
        class="-mt-2 rounded-full bg-foreground/20"
      />
    </View>
  );
}
