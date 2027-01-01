/**
 * Minimal headless test harness exercising Tone UI polish primitives (ZC-03, ZC-25, ZC-31):
 * - Width-locked `ToneButton` busy state (zero `opacity-70` graying, 30Hz spinner)
 * - Width-locked `ToneCopyButton` (`Copy -> Check` 140ms micro-pop)
 * - `ToneInput` secret reveal toggle (`masked` + `revealToggle`)
 * - `ToneScrollFade` top/bottom GPUI gradient edges
 * - `ToneDialog` zero-flash open/close
 * - `TonePopover` + `TonePopoverContent`
 */
import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import {
  ToneButton,
  ToneCard,
  ToneCopyButton,
  ToneDialog,
  ToneInput,
  TonePopover,
  TonePopoverContent,
  ToneScrollFade,
} from "./index";

const busy = signal(false);
const dialogOpen = signal(false);
const popoverOpen = signal(false);
const secretVal = signal("sk-test-12345");
const showFades = signal(true);

mount(() => (
  <View class="flex-1 bg-background font-sans p-6 gap-4">
    <ToneCard title="UI Polish Harness" elevated={true}>
      <View class="flex-row items-center gap-3">
        <ToneButton
          testID="polish-busy-btn"
          variant="primary"
          label="Save Changes"
          busy={busy()}
          onPress={() => {}}
        />
        <Button testID="toggle-busy-btn" onPress={() => busy.set(!busy())}>
          <Text class="text-xs text-foreground">Toggle Busy</Text>
        </Button>
        <ToneCopyButton
          testID="polish-copy-btn"
          text="const answer = 42;"
          label="Copy"
          copiedLabel="Copied"
        />
        <ToneButton
          testID="open-dialog-btn"
          variant="secondary"
          label="Open Dialog"
          onPress={() => dialogOpen.set(true)}
        />
        <TonePopover
          open={popoverOpen()}
          placement="top"
          onOpenChange={({ open }) => popoverOpen.set(open)}
          trigger={
            <Button testID="popover-trigger-btn" class="px-2 py-1 rounded-sm bg-tint-field">
              <Text class="text-xs text-foreground">Menu</Text>
            </Button>
          }
        >
          <TonePopoverContent testID="popover-body">
            <Text class="text-xs text-foreground">Popover Item</Text>
          </TonePopoverContent>
        </TonePopover>
      </View>

      <ToneInput
        testID="polish-secret-input"
        label="API Key"
        value={secretVal()}
        masked={true}
        revealToggle={true}
        revealLabel="Show key"
        hideLabel="Hide key"
        onChange={(v) => secretVal.set(v)}
      />

      <View class="relative h-[80px] rounded-md bg-surface overflow-hidden">
        <View class="p-3">
          <Text class="text-sm text-foreground">Scrollable region preview</Text>
        </View>
        <ToneScrollFade
          testID="polish-scroll-fade"
          surface="surface"
          showTop={showFades()}
          showBottom={showFades()}
        />
      </View>
    </ToneCard>

    <ToneDialog
      testID="polish-dialog"
      open={dialogOpen()}
      title="Confirm Action"
      description="Dialog motion initializes cleanly at frame zero."
      onClose={() => dialogOpen.set(false)}
      footer={
        <ToneButton
          testID="close-dialog-btn"
          variant="primary"
          label="Done"
          onPress={() => dialogOpen.set(false)}
        />
      }
    />
  </View>
));
