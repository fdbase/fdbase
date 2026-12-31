import { Moon, Sun } from "lucide-react";
import { useMemo } from "react";
import type { ScreenshotAsset } from "../content";
import { ToneLightbox, type ToneLightboxItem, ToneSegmentedControl } from "../tone";

interface LightboxProps {
  open: boolean;
  items: ScreenshotAsset[];
  currentIndex: number;
  useDarkVariant: boolean;
  labels: {
    close: string;
    prev: string;
    next: string;
    lightView: string;
    darkView: string;
  };
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onToggleVariant: (dark: boolean) => void;
}

export function Lightbox({
  open,
  items,
  currentIndex,
  useDarkVariant,
  labels,
  onClose,
  onNavigate,
  onToggleVariant,
}: LightboxProps) {
  const asset = items[currentIndex];
  const hasDark = Boolean(asset?.darkSrc);

  const lightboxItems = useMemo<ToneLightboxItem[]>(
    () =>
      items.map((item, idx) => {
        const useDark = idx === currentIndex && useDarkVariant && Boolean(item.darkSrc);
        return {
          src: useDark && item.darkSrc ? item.darkSrc : item.lightSrc,
          thumbnail: item.lightSrc,
          alt: item.title,
          title: item.title,
          caption: item.caption,
          aspect: item.aspect,
        };
      }),
    [items, currentIndex, useDarkVariant],
  );

  const appearanceOptions = useMemo(
    () => [
      {
        value: "light" as const,
        label: labels.lightView,
        icon: <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />,
      },
      {
        value: "dark" as const,
        label: labels.darkView,
        icon: <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />,
      },
    ],
    [labels.darkView, labels.lightView],
  );

  return (
    <ToneLightbox
      open={open}
      items={lightboxItems}
      index={currentIndex}
      onIndexChange={onNavigate}
      onClose={onClose}
      headerExtra={
        hasDark ? (
          <ToneSegmentedControl
            variant="track"
            size="sm"
            ariaLabel={labels.lightView === "浅色" ? "切换明暗外观" : "Appearance"}
            options={appearanceOptions}
            value={useDarkVariant ? "dark" : "light"}
            onChange={(val) => onToggleVariant(val === "dark")}
          />
        ) : undefined
      }
    />
  );
}
