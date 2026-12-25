import type { ListTable as VTableListTable } from "@visactor/vtable";
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";

import { useI18n } from "@/lib/i18n";
import type { TableField, TableRecord } from "@/types";

import {
  computePresenceOverlayBoxes,
  type PresenceOverlayBox,
  type TableCollaboratorPresence,
} from "./table-realtime-utils";

export function useVTablePresenceOverlay(params: {
  vtableRef: MutableRefObject<VTableListTable | null>;
  containerRef: MutableRefObject<HTMLDivElement | null>;
  peers?: ReadonlyArray<TableCollaboratorPresence>;
  records: ReadonlyArray<TableRecord>;
  fields: ReadonlyArray<TableField>;
  columnWidths: Readonly<Record<string, number>>;
  colOffset: number;
  headerHeight: number;
  fallbackHeight: number;
}) {
  const {
    vtableRef,
    containerRef,
    peers,
    records,
    fields,
    columnWidths,
    colOffset,
    headerHeight,
    fallbackHeight,
  } = params;
  const [boxes, setBoxes] = useState<PresenceOverlayBox[]>([]);
  const rafRef = useRef<number | null>(null);
  const snapRef = useRef({ peers, records, fields });
  useEffect(() => {
    snapRef.current = { peers, records, fields };
  });

  const recompute = useCallback(() => {
    const inst = vtableRef.current;
    const container = containerRef.current;
    const cur = snapRef.current;
    if (!inst || !container || !cur.peers || cur.peers.length === 0) {
      setBoxes((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const rowById = new Map<string, number>();
    for (let i = 0; i < cur.records.length; i += 1) {
      rowById.set(cur.records[i]!.id, i + 1);
    }
    const colByKey = new Map<string, number>();
    for (let i = 0; i < cur.fields.length; i += 1) {
      colByKey.set(cur.fields[i]!.field_key, i);
    }
    setBoxes(
      computePresenceOverlayBoxes({
        peers: cur.peers,
        recordRowIndexById: rowById,
        fieldColIndexByKey: colByKey,
        colOffset,
        headerHeight,
        viewportWidth: container.clientWidth || 1200,
        viewportHeight: container.clientHeight || fallbackHeight,
        getCellRect: (vCol, vRow) => inst.getCellRelativeRect?.(vCol, vRow),
      }),
    );
  }, [colOffset, containerRef, fallbackHeight, headerHeight, vtableRef]);

  const schedule = useCallback(() => {
    if (!snapRef.current.peers?.length || rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      recompute();
    });
  }, [recompute]);

  useEffect(() => {
    recompute();
  }, [columnWidths, fields, peers, recompute, records]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  return { boxes, schedule };
}

export interface TablesPresenceOverlayProps {
  boxes: ReadonlyArray<PresenceOverlayBox>;
}

/**
 * Lightweight, pointer-events-none collaborator cursor overlay (Feishu / Figma style)
 * positioned directly over the VTable Canvas container.
 * Uses stable HSL hue tokens per collaborator and NEVER triggers ListTable reconstruction.
 */
export function TablesPresenceOverlay({ boxes }: TablesPresenceOverlayProps) {
  const { t } = useI18n();
  if (boxes.length === 0) return null;

  return (
    <div
      data-testid="vtable-presence-overlay"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
    >
      {boxes.map((box) => (
        <div
          key={`${box.actorId}:${box.recordId}:${box.fieldKey}`}
          data-testid="vtable-presence-cursor"
          data-peer-actor={box.actorId}
          style={{
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
            borderColor: box.color.border,
            backgroundColor: box.editing ? box.color.editingTint : box.color.cellTint,
          }}
          className="absolute box-border rounded-[2px] border-2"
        >
          <span
            style={{
              backgroundColor: box.color.badgeBg,
              color: box.color.badgeText,
            }}
            className={
              box.labelBelow
                ? "absolute top-full left-[-2px] mt-0.5 inline-flex max-w-[160px] items-center gap-1 rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] leading-tight font-medium whitespace-nowrap shadow-[var(--tone-shadow-sm)]"
                : "absolute bottom-full left-[-2px] mb-0.5 inline-flex max-w-[160px] items-center gap-1 rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] leading-tight font-medium whitespace-nowrap shadow-[var(--tone-shadow-sm)]"
            }
          >
            <span className="truncate">{box.displayName}</span>
            {box.editing && <span className="shrink-0">· {t("tables.realtime.editingTag")}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}
