/**
 * EngineIcon — Official ACP registry brand SVGs for FDBase Space Model & CLI Agent Harnesses.
 * - Colored brand marks (`claude`, `agy`, `gemini`, `dsh`, `qwen`, `omp`) render in their exact
 *   official brand hex across Light & Dark modes (never tinted muddy).
 * - Monochrome ink marks (`fdbase`, `codex`, `pi`, `opencode`, `goose`, `cline`, `cursor`) use
 *   `tint-foreground` (or caller-provided tint class) so they stay crisp black in Light and white in Dark.
 */
import { Image, type ImageAsset, type JSX, type ViewStyle } from "nsh";
import antigravitySvg from "../../assets/icons/agents/antigravity-acp.svg";
import claudeSvg from "../../assets/icons/agents/claude-acp.svg";
import clineSvg from "../../assets/icons/agents/cline.svg";
import codexSvg from "../../assets/icons/agents/codex-acp.svg";
import cursorSvg from "../../assets/icons/agents/cursor.svg";
import dshSvg from "../../assets/icons/agents/dsh.svg";
import fdbaseSvg from "../../assets/icons/agents/fdbase.svg";
import geminiSvg from "../../assets/icons/agents/gemini.svg";
import gooseSvg from "../../assets/icons/agents/goose.svg";
import ompSvg from "../../assets/icons/agents/omp.svg";
import opencodeSvg from "../../assets/icons/agents/opencode.svg";
import piSvg from "../../assets/icons/agents/pi-acp.svg";
import qwenSvg from "../../assets/icons/agents/qwen-code.svg";
import { ToneIcon } from "./ToneIcon";

export type EngineIconKey =
  | "fdbase"
  | "claude"
  | "codex"
  | "pi"
  | "agy"
  | "gemini"
  | "opencode"
  | "dsh"
  | "goose"
  | "qwen"
  | "omp"
  | "cline"
  | "cursor";

interface EngineAssetSpec {
  src: ImageAsset;
  colored: boolean;
}

const ENGINE_ASSETS: Record<EngineIconKey, EngineAssetSpec> = {
  fdbase: { src: fdbaseSvg, colored: false },
  claude: { src: claudeSvg, colored: true },
  codex: { src: codexSvg, colored: false },
  pi: { src: piSvg, colored: false },
  agy: { src: antigravitySvg, colored: true },
  gemini: { src: geminiSvg, colored: true },
  opencode: { src: opencodeSvg, colored: false },
  dsh: { src: dshSvg, colored: true },
  goose: { src: gooseSvg, colored: false },
  qwen: { src: qwenSvg, colored: true },
  omp: { src: ompSvg, colored: true },
  cline: { src: clineSvg, colored: false },
  cursor: { src: cursorSvg, colored: false },
};

/** Normalizes any engine/harness identifier (`space:default`, `harness:claude`, `claude-agent-acp`, etc.). */
export function resolveEngineIconKey(engineId: string | null | undefined): EngineIconKey | null {
  if (!engineId) return null;
  let norm = engineId.trim().toLowerCase();
  if (!norm) return null;
  if (norm.startsWith("harness:")) norm = norm.slice("harness:".length);

  if (norm === "space:default" || norm === "space" || norm === "fdbase" || norm.startsWith("space:")) {
    return "fdbase";
  }
  if (norm.startsWith("claude")) return "claude";
  if (norm.startsWith("codex")) return "codex";
  if (norm === "pi" || norm.startsWith("pi-") || norm.startsWith("pi_")) return "pi";
  if (norm === "agy" || norm.startsWith("agy-") || norm.startsWith("antigravity")) return "agy";
  if (norm.startsWith("gemini")) return "gemini";
  if (norm.startsWith("opencode")) return "opencode";
  if (norm === "dsh" || norm.startsWith("dsh-") || norm.startsWith("deepseek")) return "dsh";
  if (norm.startsWith("goose")) return "goose";
  if (norm.startsWith("qwen")) return "qwen";
  if (norm === "omp" || norm.startsWith("omp-") || norm.includes("oh-my-pi")) return "omp";
  if (norm.startsWith("cline")) return "cline";
  if (norm.startsWith("cursor")) return "cursor";
  return null;
}

export interface EngineIconProps {
  /** Supports `"space:default"`, `"harness:claude"`, `"claude"`, `"codex"`, `"pi"`, `"agy"`, etc. */
  engineId: string;
  size?: number;
  class?: string;
  style?: ViewStyle;
}

export function EngineIcon(props: EngineIconProps): JSX.Element {
  const size = () => props.size ?? 16;
  const spec = () => {
    const key = resolveEngineIconKey(props.engineId);
    return key ? ENGINE_ASSETS[key] : null;
  };

  return (
    <If
      when={spec() !== null}
      else={
        <ToneIcon
          name="terminal"
          size={size()}
          style={props.style}
          class={props.class ?? "tint-ink-secondary"}
        />
      }
    >
      <Image
        src={spec()!.src}
        style={{ ...(props.style ?? {}), width: size(), height: size() }}
        class={`object-contain ${spec()!.colored ? (props.class ?? "") : `tint-foreground ${props.class ?? ""}`}`}
      />
    </If>
  );
}
