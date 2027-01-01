import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  Clock,
  Eye,
  Search,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type { GatewayModelEntry } from '../../api/types';
import { Popover } from '../../primitives';
import {
  AUTO_MODEL_KEY,
  encodeModelKey,
  findSelectedModel,
  formatCompactTokens,
  groupModelsByProvider,
} from './modelCatalog';
import './zcode-chat.css';

interface ModeSwitchState {
  readonly runningMode: string | null;
  readonly targetMode: string | null;
  readonly waitsForNextTurn: boolean;
}

function resolveModeSwitchState(input: {
  readonly runningMode?: string | null;
  readonly targetMode?: string | null;
  readonly modeWaits?: boolean;
}): ModeSwitchState {
  const running = input.runningMode?.trim() || null;
  const target = input.targetMode?.trim() || null;
  const waitsForNextTurn = Boolean(
    input.modeWaits || (running && target && running !== target),
  );
  return {
    runningMode: running,
    targetMode: target,
    waitsForNextTurn,
  };
}

export interface ZCodeModelSelectorProps {
  readonly models: readonly GatewayModelEntry[];
  readonly value: string;
  readonly recentKeys?: readonly string[];
  readonly disabled?: boolean;
  readonly fallbackLabel?: string;
  readonly runningMode?: string | null;
  readonly targetMode?: string | null;
  readonly modeWaits?: boolean;
  readonly onChange: (nextKey: string) => void;
  readonly onStopAndApplyMode?: () => void;
  readonly onKeepRunningMode?: () => void;
}

function ModelOptionRow({
  model,
  selected,
  onSelect,
}: {
  readonly model: GatewayModelEntry;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const showIdSub =
    model.display_name.trim().toLowerCase() !== model.id.trim().toLowerCase();

  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={`zcode-model-option tone-focus${selected ? ' is-selected' : ''}`}
      onClick={onSelect}
    >
      <span className="zcode-model-option-main">
        <span className="zcode-model-option-name">{model.display_name}</span>
        {showIdSub ? (
          <span className="zcode-model-option-sub">{model.id}</span>
        ) : null}
      </span>

      <span className="zcode-model-option-meta">
        {model.capabilities.thinking ? (
          <span
            className="zcode-model-cap-icon"
            title="支持深度思考"
            aria-label="支持深度思考"
          >
            <Brain size={12} strokeWidth={1.85} aria-hidden="true" />
          </span>
        ) : null}
        {model.capabilities.vision ? (
          <span
            className="zcode-model-cap-icon"
            title="支持视觉理解"
            aria-label="支持视觉理解"
          >
            <Eye size={12} strokeWidth={1.85} aria-hidden="true" />
          </span>
        ) : null}
        {model.capabilities.tool_use ? (
          <span
            className="zcode-model-cap-icon"
            title="支持工具调用"
            aria-label="支持工具调用"
          >
            <Wrench size={12} strokeWidth={1.85} aria-hidden="true" />
          </span>
        ) : null}
        {model.context_window > 0 ? (
          <span className="zcode-model-ctx tabular-nums">
            {formatCompactTokens(model.context_window)}
          </span>
        ) : null}
        {selected ? <Check size={13} strokeWidth={2.2} aria-hidden="true" /> : null}
      </span>
    </button>
  );
}

export function ZCodeModelSelector({
  models,
  value,
  recentKeys = [],
  disabled = false,
  fallbackLabel,
  runningMode,
  targetMode,
  modeWaits = false,
  onChange,
  onStopAndApplyMode,
  onKeepRunningMode,
}: ZCodeModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const modeState = useMemo(
    () => resolveModeSwitchState({ runningMode, targetMode, modeWaits }),
    [runningMode, targetMode, modeWaits],
  );

  const selectedEntry = useMemo(
    () => (value ? findSelectedModel(models, value) : null),
    [models, value],
  );
  const defaultEntry = useMemo(
    () => models.find((m) => m.is_default) ?? models[0] ?? null,
    [models],
  );

  const recentEntries = useMemo(() => {
    if (query.trim().length > 0 || recentKeys.length === 0) return [];
    const byKey = new Map<string, GatewayModelEntry>();
    for (const m of models) {
      byKey.set(encodeModelKey(m.provider_id, m.id), m);
    }
    const list: GatewayModelEntry[] = [];
    for (const key of recentKeys) {
      const entry = byKey.get(key);
      if (entry) list.push(entry);
    }
    return list;
  }, [models, query, recentKeys]);

  const groups = useMemo(
    () => groupModelsByProvider(models, query),
    [models, query],
  );

  const triggerLabel = selectedEntry
    ? selectedEntry.display_name
    : value
      ? value.split('::').pop() || value
      : fallbackLabel || (defaultEntry ? `自动 · ${defaultEntry.display_name}` : '自动模型');

  const triggerTitle = modeState.waitsForNextTurn
    ? `${triggerLabel}（下一轮生效${modeState.runningMode ? ` · 当前运行：${modeState.runningMode}` : ''}）`
    : triggerLabel;

  const handleSelect = (nextKey: string) => {
    onChange(nextKey);
    setOpen(false);
    setQuery('');
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (query) {
        setQuery('');
      } else {
        setOpen(false);
      }
    }
  };

  if (models.length === 0 && !fallbackLabel) {
    return null;
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) {
          requestAnimationFrame(() => searchInputRef.current?.focus());
        } else {
          setQuery('');
        }
      }}
    >
      <Popover.Trigger
        className="zcode-model-trigger tone-focus"
        disabled={disabled || models.length === 0}
        aria-label={`选择模型：当前 ${triggerTitle}`}
        title={triggerTitle}
        data-mode-waits={modeState.waitsForNextTurn ? 'true' : undefined}
      >
        {modeState.waitsForNextTurn ? (
          <Clock size={12} strokeWidth={1.85} aria-hidden="true" />
        ) : (
          <Sparkles size={12} strokeWidth={1.85} aria-hidden="true" />
        )}
        <span className="zcode-model-trigger-label">{triggerLabel}</span>
        {models.length > 0 ? (
          <ChevronDown size={12} strokeWidth={1.85} aria-hidden="true" />
        ) : null}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          className="zcode-model-positioner"
          side="top"
          align="start"
          sideOffset={8}
        >
          <Popover.Popup
            className="zcode-model-popover"
            role="listbox"
            aria-label="模型目录"
          >
            {modeState.waitsForNextTurn ? (
              <div role="status" aria-live="polite">
                <div className="zcode-model-group-label">
                  <span>
                    下一轮生效
                    {modeState.runningMode ? ` · 当前运行 ${modeState.runningMode}` : ''}
                  </span>
                  <Clock size={12} strokeWidth={1.85} aria-hidden="true" />
                </div>
                {onStopAndApplyMode ? (
                  <button
                    type="button"
                    className="zcode-model-option tone-focus"
                    onClick={() => {
                      onStopAndApplyMode();
                      setOpen(false);
                    }}
                  >
                    <span className="zcode-model-option-main">
                      <span className="zcode-model-option-name">立即停止并应用</span>
                      <span className="zcode-model-option-sub">
                        静默取消当前回合后原地续跑
                      </span>
                    </span>
                  </button>
                ) : null}
                {onKeepRunningMode ? (
                  <button
                    type="button"
                    className="zcode-model-option tone-focus"
                    onClick={() => {
                      onKeepRunningMode();
                      setOpen(false);
                    }}
                  >
                    <span className="zcode-model-option-main">
                      <span className="zcode-model-option-name">保持当前模式</span>
                    </span>
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="zcode-model-search-row">
              <Search size={13} strokeWidth={1.8} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="zcode-model-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="搜索模型或供应商…"
                aria-label="搜索模型"
              />
            </div>

            <div className="zcode-model-list">
              {!query.trim() ? (
                <button
                  type="button"
                  role="option"
                  aria-selected={value === AUTO_MODEL_KEY}
                  className={`zcode-model-option tone-focus${value === AUTO_MODEL_KEY ? ' is-selected' : ''}`}
                  onClick={() => handleSelect(AUTO_MODEL_KEY)}
                >
                  <span className="zcode-model-option-main">
                    <span className="zcode-model-option-name">自动（默认模型）</span>
                    {defaultEntry ? (
                      <span className="zcode-model-option-sub">
                        {defaultEntry.provider_name} · {defaultEntry.display_name}
                      </span>
                    ) : null}
                  </span>
                  <span className="zcode-model-option-meta">
                    {value === AUTO_MODEL_KEY ? (
                      <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                    ) : null}
                  </span>
                </button>
              ) : null}

              {recentEntries.length > 0 ? (
                <div>
                  <div className="zcode-model-group-label">
                    <span>最近使用</span>
                  </div>
                  {recentEntries.map((entry) => {
                    const key = encodeModelKey(entry.provider_id, entry.id);
                    return (
                      <ModelOptionRow
                        key={`recent-${key}`}
                        model={entry}
                        selected={value === key}
                        onSelect={() => handleSelect(key)}
                      />
                    );
                  })}
                </div>
              ) : null}

              {groups.length === 0 ? (
                <div className="zcode-model-empty">没有匹配的模型</div>
              ) : (
                groups.map((group) => (
                  <div key={group.providerId}>
                    <div className="zcode-model-group-label">
                      <span>{group.providerName}</span>
                      <span>{group.providerKind}</span>
                    </div>
                    {group.models.map((entry) => {
                      const key = encodeModelKey(entry.provider_id, entry.id);
                      return (
                        <ModelOptionRow
                          key={key}
                          model={entry}
                          selected={value === key}
                          onSelect={() => handleSelect(key)}
                        />
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
