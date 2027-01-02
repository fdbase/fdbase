/**
 * ToneIcon — Crisp 24x24 monochrome Lucide-geometry SVG icon rendered natively by NSH `<Image>`.
 * Eliminates raw Unicode glyphs across TitleBar, NavRail, workspace chrome, and views.
 */
import { Image, type ImageAsset, type JSX, type ViewStyle } from "nsh";
import activity from "../../assets/icons/activity.svg";
import alertCircle from "../../assets/icons/alert-circle.svg";
import alignLeft from "../../assets/icons/align-left.svg";
import archive from "../../assets/icons/archive.svg";
import arrowDown from "../../assets/icons/arrow-down.svg";
import arrowLeft from "../../assets/icons/arrow-left.svg";
import arrowUp from "../../assets/icons/arrow-up.svg";
import arrowUpDown from "../../assets/icons/arrow-up-down.svg";
import audioLines from "../../assets/icons/audio-lines.svg";
import barChart3 from "../../assets/icons/bar-chart-3.svg";
import bell from "../../assets/icons/bell.svg";
import blocks from "../../assets/icons/blocks.svg";
import bookMarked from "../../assets/icons/book-marked.svg";
import bookOpen from "../../assets/icons/book-open.svg";
import bookmark from "../../assets/icons/bookmark.svg";
import brain from "../../assets/icons/brain.svg";
import cable from "../../assets/icons/cable.svg";
import calendar from "../../assets/icons/calendar.svg";
import check from "../../assets/icons/check.svg";
import checkSquare from "../../assets/icons/check-square.svg";
import chevronDown from "../../assets/icons/chevron-down.svg";
import chevronLeft from "../../assets/icons/chevron-left.svg";
import chevronRight from "../../assets/icons/chevron-right.svg";
import chevronUp from "../../assets/icons/chevron-up.svg";
import clock from "../../assets/icons/clock.svg";
import code from "../../assets/icons/code.svg";
import columns from "../../assets/icons/columns.svg";
import columns2 from "../../assets/icons/columns-2.svg";
import command from "../../assets/icons/command.svg";
import compass from "../../assets/icons/compass.svg";
import copy from "../../assets/icons/copy.svg";
import cpu from "../../assets/icons/cpu.svg";
import database from "../../assets/icons/database.svg";
import externalLink from "../../assets/icons/external-link.svg";
import eye from "../../assets/icons/eye.svg";
import eyeOff from "../../assets/icons/eye-off.svg";
import file from "../../assets/icons/file.svg";
import fileSpreadsheet from "../../assets/icons/file-spreadsheet.svg";
import fileText from "../../assets/icons/file-text.svg";
import filter from "../../assets/icons/filter.svg";
import flame from "../../assets/icons/flame.svg";
import folder from "../../assets/icons/folder.svg";
import folderInput from "../../assets/icons/folder-input.svg";
import gitBranch from "../../assets/icons/git-branch.svg";
import globe from "../../assets/icons/globe.svg";
import gripVertical from "../../assets/icons/grip-vertical.svg";
import hash from "../../assets/icons/hash.svg";
import heading1 from "../../assets/icons/heading-1.svg";
import heading2 from "../../assets/icons/heading-2.svg";
import heading3 from "../../assets/icons/heading-3.svg";
import headphones from "../../assets/icons/headphones.svg";
import heart from "../../assets/icons/heart.svg";
import history from "../../assets/icons/history.svg";
import home from "../../assets/icons/home.svg";
import image from "../../assets/icons/image.svg";
import inbox from "../../assets/icons/inbox.svg";
import info from "../../assets/icons/info.svg";
import laptop from "../../assets/icons/laptop.svg";
import layers from "../../assets/icons/layers.svg";
import layoutDashboard from "../../assets/icons/layout-dashboard.svg";
import lightbulb from "../../assets/icons/lightbulb.svg";
import link from "../../assets/icons/link.svg";
import list from "../../assets/icons/list.svg";
import listOrdered from "../../assets/icons/list-ordered.svg";
import lock from "../../assets/icons/lock.svg";
import logOut from "../../assets/icons/log-out.svg";
import mapPin from "../../assets/icons/map-pin.svg";
import maximize2 from "../../assets/icons/maximize-2.svg";
import messageSquare from "../../assets/icons/message-square.svg";
import mic from "../../assets/icons/mic.svg";
import minimize2 from "../../assets/icons/minimize-2.svg";
import minus from "../../assets/icons/minus.svg";
import moon from "../../assets/icons/moon.svg";
import moreHorizontal from "../../assets/icons/more-horizontal.svg";
import pkg from "../../assets/icons/package.svg";
import palette from "../../assets/icons/palette.svg";
import panelLeft from "../../assets/icons/panel-left.svg";
import panelRight from "../../assets/icons/panel-right.svg";
import panelRightOpen from "../../assets/icons/panel-right-open.svg";
import paperclip from "../../assets/icons/paperclip.svg";
import pencil from "../../assets/icons/pencil.svg";
import plus from "../../assets/icons/plus.svg";
import quote from "../../assets/icons/quote.svg";
import redo2 from "../../assets/icons/redo-2.svg";
import refreshCw from "../../assets/icons/refresh-cw.svg";
import rocket from "../../assets/icons/rocket.svg";
import rotateCcw from "../../assets/icons/rotate-ccw.svg";
import search from "../../assets/icons/search.svg";
import server from "../../assets/icons/server.svg";
import settings from "../../assets/icons/settings.svg";
import shield from "../../assets/icons/shield.svg";
import sigma from "../../assets/icons/sigma.svg";
import slidersHorizontal from "../../assets/icons/sliders-horizontal.svg";
import sparkles from "../../assets/icons/sparkles.svg";
import star from "../../assets/icons/star.svg";
import starFilled from "../../assets/icons/star-filled.svg";
import store from "../../assets/icons/store.svg";
import sun from "../../assets/icons/sun.svg";
import table2 from "../../assets/icons/table-2.svg";
import tag from "../../assets/icons/tag.svg";
import target from "../../assets/icons/target.svg";
import terminal from "../../assets/icons/terminal.svg";
import trash2 from "../../assets/icons/trash-2.svg";
import typeIcon from "../../assets/icons/type.svg";
import undo2 from "../../assets/icons/undo-2.svg";
import upload from "../../assets/icons/upload.svg";
import users from "../../assets/icons/users.svg";
import volume2 from "../../assets/icons/volume-2.svg";
import wand2 from "../../assets/icons/wand-2.svg";
import workflow from "../../assets/icons/workflow.svg";
import x from "../../assets/icons/x.svg";
import zap from "../../assets/icons/zap.svg";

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
  | "chevron-up"
  | "panel-left"
  | "panel-right"
  | "panel-right-open"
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
  | "lock"
  | "link"
  | "star"
  | "star-filled"
  | "image"
  | "sparkles"
  | "copy"
  | "trash-2"
  | "pencil"
  | "arrow-up"
  | "arrow-down"
  | "folder-input"
  | "upload"
  | "grip-vertical"
  | "heading-1"
  | "heading-2"
  | "heading-3"
  | "list"
  | "list-ordered"
  | "check-square"
  | "quote"
  | "code"
  | "minus"
  | "paperclip"
  | "file"
  | "bookmark"
  | "compass"
  | "cpu"
  | "database"
  | "flame"
  | "globe"
  | "hash"
  | "heart"
  | "layers"
  | "lightbulb"
  | "map-pin"
  | "package"
  | "palette"
  | "rocket"
  | "shield"
  | "tag"
  | "target"
  | "zap"
  | "inbox"
  | "rotate-ccw"
  | "archive"
  | "columns"
  | "filter"
  | "arrow-up-down"
  | "maximize-2"
  | "minimize-2"
  | "eye"
  | "wand-2"
  | "external-link"
  | "clock"
  | "undo-2"
  | "redo-2"
  | "alert-circle"
  | "sigma"
  | "workflow"
  | "sliders-horizontal"
  | "layout-dashboard"
  | "columns-2"
  | "eye-off"
  | "type"
  | "align-left"
  | "info"
  | "book-marked"
  | "file-spreadsheet"
  | "history"
  | "command"
  | "log-out"
  | "arrow-left"
  | "cable"
  | "server"
  | "bar-chart-3"
  | "activity"
  | "audio-lines"
  | "headphones"
  | "volume-2";

export const ICON_ASSETS: Record<ToneIconName, ImageAsset> = {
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
  "chevron-up": chevronUp,
  "panel-left": panelLeft,
  "panel-right": panelRight,
  "panel-right-open": panelRightOpen,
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
  link,
  star,
  "star-filled": starFilled,
  image,
  sparkles,
  copy,
  "trash-2": trash2,
  pencil,
  "arrow-up": arrowUp,
  "arrow-down": arrowDown,
  "folder-input": folderInput,
  upload,
  "grip-vertical": gripVertical,
  "heading-1": heading1,
  "heading-2": heading2,
  "heading-3": heading3,
  list,
  "list-ordered": listOrdered,
  "check-square": checkSquare,
  quote,
  code,
  minus,
  paperclip,
  file,
  bookmark,
  compass,
  cpu,
  database,
  flame,
  globe,
  hash,
  heart,
  layers,
  lightbulb,
  "map-pin": mapPin,
  package: pkg,
  palette,
  rocket,
  shield,
  tag,
  target,
  zap,
  inbox,
  "rotate-ccw": rotateCcw,
  archive,
  columns,
  filter,
  "arrow-up-down": arrowUpDown,
  "maximize-2": maximize2,
  "minimize-2": minimize2,
  eye,
  "wand-2": wand2,
  "external-link": externalLink,
  clock,
  "undo-2": undo2,
  "redo-2": redo2,
  "alert-circle": alertCircle,
  sigma,
  workflow,
  "sliders-horizontal": slidersHorizontal,
  "layout-dashboard": layoutDashboard,
  "columns-2": columns2,
  "eye-off": eyeOff,
  type: typeIcon,
  "align-left": alignLeft,
  info,
  "book-marked": bookMarked,
  "file-spreadsheet": fileSpreadsheet,
  history,
  command,
  "log-out": logOut,
  "arrow-left": arrowLeft,
  cable,
  server,
  "bar-chart-3": barChart3,
  activity,
  "audio-lines": audioLines,
  headphones,
  "volume-2": volume2,
};

export const TONE_ICON_NAMES: readonly ToneIconName[] = Object.keys(
  ICON_ASSETS,
) as ToneIconName[];

export function isToneIconName(value: string | null | undefined): value is ToneIconName {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ICON_ASSETS, value);
}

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
      src={ICON_ASSETS[props.name]}
      style={{ ...(props.style ?? {}), width: size(), height: size() }}
      class={`tint-ink-secondary ${props.class ?? ""}`}
    />
  );
}
