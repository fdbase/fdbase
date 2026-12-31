/**
 * ToneIcon — Crisp 24x24 monochrome Lucide-geometry SVG icon rendered natively by NSH `<Image>`.
 * Eliminates raw Unicode glyphs across TitleBar, NavRail, and views.
 */
import { Image, type ImageAsset, type JSX, type ViewStyle } from "nsh";
import bell from "../../assets/icons/bell.svg";
import blocks from "../../assets/icons/blocks.svg";
import bookOpen from "../../assets/icons/book-open.svg";
import brain from "../../assets/icons/brain.svg";
import calendar from "../../assets/icons/calendar.svg";
import check from "../../assets/icons/check.svg";
import chevronDown from "../../assets/icons/chevron-down.svg";
import chevronLeft from "../../assets/icons/chevron-left.svg";
import chevronRight from "../../assets/icons/chevron-right.svg";
import fileText from "../../assets/icons/file-text.svg";
import folder from "../../assets/icons/folder.svg";
import gitBranch from "../../assets/icons/git-branch.svg";
import home from "../../assets/icons/home.svg";
import laptop from "../../assets/icons/laptop.svg";
import lock from "../../assets/icons/lock.svg";
import messageSquare from "../../assets/icons/message-square.svg";
import mic from "../../assets/icons/mic.svg";
import moon from "../../assets/icons/moon.svg";
import moreHorizontal from "../../assets/icons/more-horizontal.svg";
import panelLeft from "../../assets/icons/panel-left.svg";
import panelRight from "../../assets/icons/panel-right.svg";
import plus from "../../assets/icons/plus.svg";
import refreshCw from "../../assets/icons/refresh-cw.svg";
import search from "../../assets/icons/search.svg";
import settings from "../../assets/icons/settings.svg";
import store from "../../assets/icons/store.svg";
import sun from "../../assets/icons/sun.svg";
import table2 from "../../assets/icons/table-2.svg";
import terminal from "../../assets/icons/terminal.svg";
import users from "../../assets/icons/users.svg";
import x from "../../assets/icons/x.svg";

export type ToneIconName =
  | "home"
  | "book-open"
  | "table-2"
  | "folder"
  | "brain"
  | "message-square"
  | "settings"
  | "chevron-left"
  | "chevron-right"
  | "chevron-down"
  | "panel-left"
  | "panel-right"
  | "search"
  | "plus"
  | "bell"
  | "laptop"
  | "users"
  | "x"
  | "check"
  | "sun"
  | "moon"
  | "terminal"
  | "git-branch"
  | "mic"
  | "file-text"
  | "blocks"
  | "refresh-cw"
  | "store"
  | "more-horizontal"
  | "calendar"
  | "lock";

const ICON_MAP: Record<ToneIconName, ImageAsset> = {
  home,
  "book-open": bookOpen,
  "table-2": table2,
  folder,
  brain,
  "message-square": messageSquare,
  settings,
  "chevron-left": chevronLeft,
  "chevron-right": chevronRight,
  "chevron-down": chevronDown,
  "panel-left": panelLeft,
  "panel-right": panelRight,
  search,
  plus,
  bell,
  laptop,
  users,
  x,
  check,
  sun,
  moon,
  terminal,
  "git-branch": gitBranch,
  mic,
  "file-text": fileText,
  blocks,
  "refresh-cw": refreshCw,
  store,
  "more-horizontal": moreHorizontal,
  calendar,
  lock,
};

export interface ToneIconProps {
  name: ToneIconName;
  size?: number;
  class?: string;
  style?: ViewStyle;
}

export function ToneIcon(props: ToneIconProps): JSX.Element {
  const size = () => props.size ?? 16;
  return (
    <Image
      src={ICON_MAP[props.name]}
      style={{ ...(props.style ?? {}), width: size(), height: size() }}
      class={`tint-ink-secondary ${props.class ?? ""}`}
    />
  );
}
