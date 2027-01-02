/**
 * CalendarManagerDialog — Create, edit, and delete non-default calendars for the active space.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CalendarSummary,
  CreateCalendarRequest,
  UpdateCalendarRequest,
} from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import { CALENDAR_COLOR_OPTIONS, resolveCalendarDotClass } from "./calendarModel";

export interface CalendarManagerDialogProps {
  open: boolean;
  spaceId: string;
  calendars: () => CalendarSummary[];
  onClose: () => void;
  onCreate: (body: CreateCalendarRequest) => Promise<void>;
  onUpdate: (calendarId: string, body: UpdateCalendarRequest) => Promise<void>;
  onDelete: (calendarId: string) => Promise<void>;
}

export function CalendarManagerDialog(props: CalendarManagerDialogProps): JSX.Element {
  return (
    <If when={props.open}>
      <CalendarManagerDialogInner
        spaceId={props.spaceId}
        calendars={props.calendars}
        onClose={props.onClose}
        onCreate={props.onCreate}
        onUpdate={props.onUpdate}
        onDelete={props.onDelete}
      />
    </If>
  );
}

interface InnerProps {
  spaceId: string;
  calendars: () => CalendarSummary[];
  onClose: () => void;
  onCreate: (body: CreateCalendarRequest) => Promise<void>;
  onUpdate: (calendarId: string, body: UpdateCalendarRequest) => Promise<void>;
  onDelete: (calendarId: string) => Promise<void>;
}

function CalendarManagerDialogInner(props: InnerProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const editingId = signal<string | null>(null);
  const name = signal("");
  const description = signal("");
  const timezone = signal("Asia/Shanghai");
  const color = signal(CALENDAR_COLOR_OPTIONS[0].hex);
  const busy = signal(false);

  const resetForm = () => {
    editingId.set(null);
    name.set("");
    description.set("");
    timezone.set("Asia/Shanghai");
    color.set(CALENDAR_COLOR_OPTIONS[0].hex);
  };

  const startEdit = (cal: CalendarSummary) => {
    editingId.set(cal.id);
    name.set(cal.name);
    description.set(cal.description || "");
    timezone.set(cal.timezone || "UTC");
    color.set(cal.color || CALENDAR_COLOR_OPTIONS[0].hex);
  };

  const handleSubmit = async () => {
    const trimmed = name().trim();
    if (!trimmed) return;
    busy.set(true);
    try {
      const targetId = editingId();
      if (targetId) {
        await props.onUpdate(targetId, {
          name: trimmed,
          description: description().trim(),
          timezone: timezone().trim() || "UTC",
          color: color(),
        });
      } else {
        await props.onCreate({
          space_id: props.spaceId,
          name: trimmed,
          description: description().trim() || undefined,
          timezone: timezone().trim() || "UTC",
          color: color(),
        });
      }
      resetForm();
    } finally {
      busy.set(false);
    }
  };

  const handleDelete = async (calId: string) => {
    busy.set(true);
    try {
      await props.onDelete(calId);
      if (editingId() === calId) resetForm();
    } finally {
      busy.set(false);
    }
  };

  return (
    <ToneDialog
      open={true}
      testID="cal-manager-dialog"
      title={t("calendar.mgr.title")}
      description={t("calendar.mgr.desc")}
      widthClass="w-[540px]"
      showCloseButton={true}
      onClose={props.onClose}
    >
      {/* Existing Calendars List */}
      <Scroll class="max-h-[200px]" contentClass="gap-1.5">
        <Each of={props.calendars()} key={(cal) => cal.id}>
          {(cal) => (
            <View
              testID={`cal-mgr-row-${cal().id}`}
              style={G2}
              class="flex-row items-center justify-between gap-2 rounded-md bg-surface border border-border px-3 py-2"
            >
              <View class="flex-row items-center gap-2 min-w-0 flex-1">
                <View class={`h-2.5 w-2.5 rounded-full shrink-0 ${resolveCalendarDotClass(cal().color)}`} />
                <View class="min-w-0 flex-1">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-base font-medium text-foreground truncate">{cal().name}</Text>
                    <If when={cal().is_default}>
                      <ToneBadge label={t("calendar.mgr.defaultBadge")} tone="accent" />
                    </If>
                  </View>
                  <Text class="text-sm text-ink-tertiary truncate">{cal().timezone}</Text>
                </View>
              </View>

              <View class="flex-row items-center gap-1 shrink-0">
                <ToneButton
                  testID={`cal-mgr-edit-${cal().id}`}
                  variant="ghost"
                  size="sm"
                  label={t("common.edit")}
                  onPress={() => startEdit(cal())}
                />
                <If when={!cal().is_default}>
                  <ToneButton
                    testID={`cal-mgr-delete-${cal().id}`}
                    variant="ghost"
                    size="icon"
                    disabled={busy()}
                    accessibilityLabel={t("common.delete")}
                    onPress={() => void handleDelete(cal().id)}
                  >
                    <ToneIcon name="trash-2" size={14} class="tint-destructive" />
                  </ToneButton>
                </If>
              </View>
            </View>
          )}
        </Each>
      </Scroll>

      {/* Create / Edit Calendar Form */}
      <View class="pt-3 border-t border-border gap-2.5">
        <ToneInput
          testID="cal-mgr-name-input"
          label={t("calendar.mgr.name")}
          placeholder={t("calendar.mgr.namePlaceholder")}
          value={name()}
          onChange={(val) => name.set(val)}
        />
        <View class="flex-row gap-2.5">
          <View class="flex-1">
            <ToneInput
              testID="cal-mgr-tz-input"
              label={t("calendar.mgr.timezone")}
              placeholder="Asia/Shanghai"
              value={timezone()}
              onChange={(val) => timezone.set(val)}
            />
          </View>
          <View class="flex-1">
            <ToneInput
              testID="cal-mgr-desc-input"
              label={t("calendar.mgr.description")}
              placeholder={t("calendar.mgr.description")}
              value={description()}
              onChange={(val) => description.set(val)}
            />
          </View>
        </View>

        <View class="gap-1">
          <Text class="text-base font-medium text-ink-secondary">{t("calendar.mgr.color")}</Text>
          <View class="flex-row items-center gap-2 flex-wrap">
            <Each of={CALENDAR_COLOR_OPTIONS} key={(opt) => opt.id}>
              {(opt) => {
                const selected = () => color().toLowerCase() === opt().hex.toLowerCase();
                return (
                  <Button
                    testID={`cal-mgr-color-${opt().id}`}
                    style={{ ...G2, ...MOTION.press }}
                    onPress={() => color.set(opt().hex)}
                    class={`min-h-8 py-1 px-2.5 rounded-full flex-row items-center gap-1.5 ${
                      selected()
                        ? "bg-tint-strong border border-outline"
                        : "bg-tint-group hover:bg-tint-field"
                    }`}
                  >
                    <View class={`h-2.5 w-2.5 rounded-full ${opt().dotClass}`} />
                    <Text class="text-base text-foreground">
                      {isZh() ? opt().labelZh : opt().labelEn}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </View>

        <View class="flex-row items-center justify-end gap-2 pt-1">
          <If when={editingId() !== null}>
            <ToneButton
              testID="cal-mgr-cancel-edit-btn"
              variant="ghost"
              size="sm"
              label={t("common.cancel")}
              onPress={resetForm}
            />
          </If>
          <ToneButton
            testID="cal-mgr-save-btn"
            variant="primary"
            size="sm"
            busy={busy()}
            disabled={!name().trim()}
            label={editingId() ? t("calendar.mgr.updateCta") : t("calendar.mgr.createCta")}
            onPress={() => void handleSubmit()}
          />
        </View>
      </View>
    </ToneDialog>
  );
}
