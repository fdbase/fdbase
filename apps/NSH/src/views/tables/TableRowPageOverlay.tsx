/**
 * TableRowPageOverlay — Compatibility wrapper re-exporting W23 `RowAsPageModal`.
 */
import type { JSX } from "nsh";
import { activeSpaceId } from "../../lib/store";
import { RowAsPageModal, type RowAsPageModalProps } from "./RowAsPageModal";

export type TableRowPageOverlayProps = Omit<RowAsPageModalProps, "spaceId"> & {
  spaceId?: string;
};

export function TableRowPageOverlay(props: TableRowPageOverlayProps): JSX.Element {
  return <RowAsPageModal {...props} spaceId={props.spaceId ?? activeSpaceId()} />;
}
