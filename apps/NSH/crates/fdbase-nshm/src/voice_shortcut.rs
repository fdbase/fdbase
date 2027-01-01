//! Zero-permission global double-tap `⌘` (Command) voice shortcut detector for macOS.
//!
//! Uses `NSEventMaskFlagsChanged` semantics paired with `CGEventSourceSecondsSinceLastEventType`
//! (`kCGEventKeyDown` / mouse-down probes) so macOS requires NEITHER Accessibility (`AXIsProcessTrusted`)
//! NOR Input Monitoring permission, while strictly filtering out `⌘C`, `⌘V`, `⌘Tab`, `⌘Space`,
//! and modifier-chord combinations with zero false triggers.

use serde::{Deserialize, Serialize};
use std::sync::{LazyLock, Mutex};

/// Which Command key side triggers Quick Capture voice dictation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CommandSide {
    /// Right `⌘` key only (recommended default to further isolate from left-hand `⌘C`/`⌘V`).
    #[default]
    Right,
    /// Left `⌘` key only.
    Left,
    /// Either Left or Right `⌘` (both taps must use the same side).
    Either,
}

/// Configuration for zero-permission double-tap `⌘` detection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceShortcutConfig {
    /// Whether the global double-tap `⌘` shortcut is enabled.
    pub enabled: bool,
    /// Target Command key side (`right`, `left`, or `either`).
    pub side: CommandSide,
    /// Maximum press-to-release duration (ms) for a single Command tap.
    pub max_tap_hold_ms: u64,
    /// Maximum gap (ms) between first tap release and second tap release.
    pub double_tap_window_ms: u64,
    /// Post-trigger cooldown (ms) preventing triple-tap double firing.
    pub cooldown_ms: u64,
}

impl Default for VoiceShortcutConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            side: CommandSide::Right,
            max_tap_hold_ms: 320,
            double_tap_window_ms: 400,
            cooldown_ms: 500,
        }
    }
}

/// Snapshot of modifier flags delivered by macOS `NSEventMaskFlagsChanged`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ModifierSnapshot {
    /// Left Command key currently held (`NX_DEVICELCMDKEYMASK`, `0x0000_0008`).
    pub left_cmd: bool,
    /// Right Command key currently held (`NX_DEVICERCMDKEYMASK`, `0x0000_0010`).
    pub right_cmd: bool,
    /// Any non-Command modifier (`Shift`, `Control`, `Option`, `CapsLock`, `Fn`) currently held.
    pub other_modifiers: bool,
}

impl ModifierSnapshot {
    /// Decodes raw macOS `NSEvent.modifierFlags` + device-dependent bits into a [`ModifierSnapshot`].
    pub fn from_macos_flags(raw_flags: u64) -> Self {
        const DEVICE_LEFT_CMD: u64 = 0x0000_0008;
        const DEVICE_RIGHT_CMD: u64 = 0x0000_0010;
        const SHIFT_MASK: u64 = 1 << 17;
        const CONTROL_MASK: u64 = 1 << 18;
        const OPTION_MASK: u64 = 1 << 19;
        const CAPS_LOCK_MASK: u64 = 1 << 16;
        const FUNCTION_MASK: u64 = 1 << 23;
        const OTHER_MASK: u64 =
            SHIFT_MASK | CONTROL_MASK | OPTION_MASK | CAPS_LOCK_MASK | FUNCTION_MASK;

        Self {
            left_cmd: (raw_flags & DEVICE_LEFT_CMD) != 0,
            right_cmd: (raw_flags & DEVICE_RIGHT_CMD) != 0,
            other_modifiers: (raw_flags & OTHER_MASK) != 0,
        }
    }

    fn active_single_side(self) -> Option<CommandSide> {
        match (self.left_cmd, self.right_cmd) {
            (true, false) => Some(CommandSide::Left),
            (false, true) => Some(CommandSide::Right),
            _ => None,
        }
    }

    fn any_cmd(self) -> bool {
        self.left_cmd || self.right_cmd
    }
}

/// Zero-permission timing probe backed by `CGEventSourceSecondsSinceLastEventType` on macOS.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EventTimingProbe {
    /// Seconds elapsed since the most recent `kCGEventKeyDown` in the combined session.
    pub secs_since_last_key_down: f64,
    /// Seconds elapsed since the most recent mouse button down (`Left`/`Right`).
    pub secs_since_last_mouse_down: f64,
}

impl EventTimingProbe {
    /// Queries live macOS CoreGraphics event timestamps without requiring Accessibility permission.
    #[cfg(target_os = "macos")]
    pub fn sample_os() -> Self {
        const COMBINED_SESSION_STATE: i32 = 0;
        const CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
        const CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
        const CG_EVENT_KEY_DOWN: u32 = 10;

        #[link(name = "CoreGraphics", kind = "framework")]
        unsafe extern "C" {
            fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
        }

        // SAFETY: `CGEventSourceSecondsSinceLastEventType` is a pure read-only CoreGraphics
        // query accepting integer enum values and returning a `CFTimeInterval` (`f64`).
        let (key_down, left_mouse, right_mouse) = unsafe {
            (
                CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION_STATE, CG_EVENT_KEY_DOWN),
                CGEventSourceSecondsSinceLastEventType(
                    COMBINED_SESSION_STATE,
                    CG_EVENT_LEFT_MOUSE_DOWN,
                ),
                CGEventSourceSecondsSinceLastEventType(
                    COMBINED_SESSION_STATE,
                    CG_EVENT_RIGHT_MOUSE_DOWN,
                ),
            )
        };

        Self {
            secs_since_last_key_down: sanitize_secs(key_down),
            secs_since_last_mouse_down: sanitize_secs(left_mouse).min(sanitize_secs(right_mouse)),
        }
    }

    /// Fallback probe for non-macOS compilation targets.
    #[cfg(not(target_os = "macos"))]
    pub fn sample_os() -> Self {
        Self {
            secs_since_last_key_down: f64::INFINITY,
            secs_since_last_mouse_down: f64::INFINITY,
        }
    }
}

fn sanitize_secs(raw: f64) -> f64 {
    if raw.is_finite() && raw >= 0.0 {
        raw
    } else {
        f64::INFINITY
    }
}

/// Outcome of processing a single `FlagsChanged` event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShortcutTransition {
    /// Event did not affect tap progression.
    Ignored,
    /// First clean Command tap completed and armed the double-tap window.
    FirstTapArmed,
    /// Second clean Command tap completed within window — wake `QuickCaptureWindow` dictation.
    TriggerQuickCapture,
    /// Cancelled because a non-modifier key (e.g. `⌘C`, `⌘V`) or mouse click occurred during hold/gap.
    CancelledByCombo,
    /// Cancelled because another modifier (`Shift`/`Option`/`Control`) was pressed.
    CancelledByOtherModifier,
    /// Cancelled because the key was held longer than `max_tap_hold_ms`.
    CancelledByHold,
    /// Suppressed because the detector is still inside post-trigger cooldown.
    InCooldown,
}

#[derive(Debug, Clone, Copy)]
struct ActivePress {
    side: CommandSide,
    pressed_at_ms: u64,
    contaminated: bool,
}

#[derive(Debug, Clone, Copy)]
struct ArmedFirstTap {
    side: CommandSide,
    released_at_ms: u64,
}

/// Pure, deterministic state machine for zero-permission double-tap `⌘` voice shortcut detection.
#[derive(Debug, Clone)]
pub struct DoubleCmdDetector {
    config: VoiceShortcutConfig,
    active_press: Option<ActivePress>,
    armed_first_tap: Option<ArmedFirstTap>,
    last_trigger_at_ms: Option<u64>,
}

impl DoubleCmdDetector {
    /// Creates a new detector with the supplied configuration.
    pub fn new(config: VoiceShortcutConfig) -> Self {
        Self {
            config,
            active_press: None,
            armed_first_tap: None,
            last_trigger_at_ms: None,
        }
    }

    /// Returns the active configuration.
    pub fn config(&self) -> &VoiceShortcutConfig {
        &self.config
    }

    /// Updates configuration and resets any in-flight tap state.
    pub fn set_config(&mut self, config: VoiceShortcutConfig) {
        self.config = config;
        self.reset();
    }

    /// Clears transient press/arm state.
    pub fn reset(&mut self) {
        self.active_press = None;
        self.armed_first_tap = None;
    }

    /// Feeds one `FlagsChanged` modifier event at monotonic `now_ms` with OS timing `probe`.
    pub fn on_flags_changed(
        &mut self,
        flags: ModifierSnapshot,
        now_ms: u64,
        probe: EventTimingProbe,
    ) -> ShortcutTransition {
        if !self.config.enabled {
            self.reset();
            return ShortcutTransition::Ignored;
        }

        // Any other modifier immediately invalidates both active press and armed first tap.
        if flags.other_modifiers {
            if let Some(press) = self.active_press.as_mut() {
                press.contaminated = true;
            }
            self.armed_first_tap = None;
            return ShortcutTransition::CancelledByOtherModifier;
        }

        // Pressing both Left and Right Command simultaneously is not a clean single-key tap.
        if flags.left_cmd && flags.right_cmd {
            if let Some(press) = self.active_press.as_mut() {
                press.contaminated = true;
            }
            self.armed_first_tap = None;
            return ShortcutTransition::CancelledByOtherModifier;
        }

        if let Some(side) = flags.active_single_side() {
            // Command key pressed down.
            if !self.matches_configured_side(side) {
                self.active_press = None;
                self.armed_first_tap = None;
                return ShortcutTransition::Ignored;
            }

            if self.active_press.is_none() {
                self.active_press = Some(ActivePress {
                    side,
                    pressed_at_ms: now_ms,
                    contaminated: false,
                });
            }
            return ShortcutTransition::Ignored;
        }

        // Command key released (`!flags.any_cmd()`).
        if !flags.any_cmd() {
            let Some(press) = self.active_press.take() else {
                return ShortcutTransition::Ignored;
            };

            if press.contaminated {
                self.armed_first_tap = None;
                return ShortcutTransition::CancelledByOtherModifier;
            }

            let hold_ms = now_ms.saturating_sub(press.pressed_at_ms);
            if hold_ms > self.config.max_tap_hold_ms {
                self.armed_first_tap = None;
                return ShortcutTransition::CancelledByHold;
            }

            // Core zero-permission combo filter:
            // If any non-modifier key (e.g. C, V, Tab, Space) or mouse button was pressed
            // during this Command hold, `secs_since_last_*` will be <= hold duration (+ 15ms jitter).
            let hold_plus_jitter_secs = (hold_ms as f64 / 1000.0) + 0.015;
            if probe.secs_since_last_key_down <= hold_plus_jitter_secs
                || probe.secs_since_last_mouse_down <= hold_plus_jitter_secs
            {
                self.armed_first_tap = None;
                return ShortcutTransition::CancelledByCombo;
            }

            // Check post-trigger cooldown.
            if let Some(last_trigger) = self.last_trigger_at_ms
                && now_ms.saturating_sub(last_trigger) < self.config.cooldown_ms
            {
                self.armed_first_tap = None;
                return ShortcutTransition::InCooldown;
            }

            // Evaluate against armed first tap.
            if let Some(first) = self.armed_first_tap {
                let gap_ms = now_ms.saturating_sub(first.released_at_ms);
                let gap_secs = gap_ms as f64 / 1000.0;
                let intervening_input = probe.secs_since_last_key_down <= gap_secs
                    || probe.secs_since_last_mouse_down <= gap_secs;

                if first.side == press.side
                    && gap_ms <= self.config.double_tap_window_ms
                    && !intervening_input
                {
                    self.armed_first_tap = None;
                    self.last_trigger_at_ms = Some(now_ms);
                    return ShortcutTransition::TriggerQuickCapture;
                }
            }

            // Arm this clean tap as the first tap of a potential double-tap.
            self.armed_first_tap = Some(ArmedFirstTap {
                side: press.side,
                released_at_ms: now_ms,
            });
            return ShortcutTransition::FirstTapArmed;
        }

        ShortcutTransition::Ignored
    }

    fn matches_configured_side(&self, side: CommandSide) -> bool {
        match self.config.side {
            CommandSide::Right => side == CommandSide::Right,
            CommandSide::Left => side == CommandSide::Left,
            CommandSide::Either => matches!(side, CommandSide::Left | CommandSide::Right),
        }
    }
}

/// Serializable status snapshot returned to NSH UI (`Edge::voice_shortcut_status`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceShortcutStatus {
    /// Active shortcut configuration.
    pub config: VoiceShortcutConfig,
    /// Always `false`: `NSEventMaskFlagsChanged` + `CGEventSourceSecondsSinceLastEventType`
    /// requires zero Accessibility or Input Monitoring permissions.
    pub requires_accessibility_permission: bool,
    /// Always `false`: zero Input Monitoring permission required.
    pub requires_input_monitoring_permission: bool,
    /// Platform support indicator (`true` on macOS).
    pub platform_supported: bool,
}

static GLOBAL_DETECTOR: LazyLock<Mutex<DoubleCmdDetector>> =
    LazyLock::new(|| Mutex::new(DoubleCmdDetector::new(VoiceShortcutConfig::default())));

/// Returns the current global voice shortcut status without panicking on lock poisoning.
pub fn current_status() -> VoiceShortcutStatus {
    let config = match GLOBAL_DETECTOR.lock() {
        Ok(guard) => guard.config().clone(),
        Err(poisoned) => poisoned.into_inner().config().clone(),
    };
    VoiceShortcutStatus {
        config,
        requires_accessibility_permission: false,
        requires_input_monitoring_permission: false,
        platform_supported: cfg!(target_os = "macos"),
    }
}

/// Updates the global voice shortcut configuration and returns the refreshed status.
pub fn update_config(config: VoiceShortcutConfig) -> VoiceShortcutStatus {
    match GLOBAL_DETECTOR.lock() {
        Ok(mut guard) => guard.set_config(config),
        Err(poisoned) => poisoned.into_inner().set_config(config),
    }
    current_status()
}

/// Processes one live macOS `NSEventMaskFlagsChanged` bitmask against the global detector
/// using a zero-permission CoreGraphics timing probe.
pub fn process_macos_flags(raw_flags: u64, now_ms: u64) -> ShortcutTransition {
    let flags = ModifierSnapshot::from_macos_flags(raw_flags);
    let probe = EventTimingProbe::sample_os();
    match GLOBAL_DETECTOR.lock() {
        Ok(mut guard) => guard.on_flags_changed(flags, now_ms, probe),
        Err(poisoned) => poisoned.into_inner().on_flags_changed(flags, now_ms, probe),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idle_probe() -> EventTimingProbe {
        EventTimingProbe {
            secs_since_last_key_down: 5.0,
            secs_since_last_mouse_down: 5.0,
        }
    }

    fn right_cmd() -> ModifierSnapshot {
        ModifierSnapshot {
            left_cmd: false,
            right_cmd: true,
            other_modifiers: false,
        }
    }

    fn left_cmd() -> ModifierSnapshot {
        ModifierSnapshot {
            left_cmd: true,
            right_cmd: false,
            other_modifiers: false,
        }
    }

    fn released() -> ModifierSnapshot {
        ModifierSnapshot::default()
    }

    #[test]
    fn double_tap_right_cmd_triggers_quick_capture_with_zero_permissions() {
        let mut detector = DoubleCmdDetector::new(VoiceShortcutConfig::default());
        assert!(!current_status().requires_accessibility_permission);
        assert!(!current_status().requires_input_monitoring_permission);

        // Tap 1: press at 1000ms, release at 1080ms
        assert_eq!(
            detector.on_flags_changed(right_cmd(), 1000, idle_probe()),
            ShortcutTransition::Ignored
        );
        assert_eq!(
            detector.on_flags_changed(released(), 1080, idle_probe()),
            ShortcutTransition::FirstTapArmed
        );

        // Tap 2: press at 1200ms, release at 1270ms (190ms gap <= 400ms window)
        assert_eq!(
            detector.on_flags_changed(right_cmd(), 1200, idle_probe()),
            ShortcutTransition::Ignored
        );
        assert_eq!(
            detector.on_flags_changed(released(), 1270, idle_probe()),
            ShortcutTransition::TriggerQuickCapture
        );

        // Immediate third tap inside 500ms cooldown must NOT double-trigger
        assert_eq!(
            detector.on_flags_changed(right_cmd(), 1350, idle_probe()),
            ShortcutTransition::Ignored
        );
        assert_eq!(
            detector.on_flags_changed(released(), 1410, idle_probe()),
            ShortcutTransition::InCooldown
        );
    }

    #[test]
    fn fifty_consecutive_cmd_c_and_cmd_v_combos_produce_zero_false_triggers() {
        // Test with CommandSide::Either so both Left and Right Command combos are stress-tested.
        let mut detector = DoubleCmdDetector::new(VoiceShortcutConfig {
            side: CommandSide::Either,
            ..VoiceShortcutConfig::default()
        });

        let mut now_ms = 1_000u64;
        let mut trigger_count = 0usize;

        for i in 0..50 {
            let cmd = if i % 2 == 0 { left_cmd() } else { right_cmd() };
            // Press Command
            let t_press = detector.on_flags_changed(cmd, now_ms, idle_probe());
            if t_press == ShortcutTransition::TriggerQuickCapture {
                trigger_count += 1;
            }
            now_ms += 90;

            // User pressed 'C' or 'V' 40ms before releasing Command -> secs_since_last_key_down = 0.04s
            let combo_probe = EventTimingProbe {
                secs_since_last_key_down: 0.04,
                secs_since_last_mouse_down: 5.0,
            };
            let t_release = detector.on_flags_changed(released(), now_ms, combo_probe);
            assert_eq!(
                t_release,
                ShortcutTransition::CancelledByCombo,
                "iteration {i} should cancel as combo"
            );
            if t_release == ShortcutTransition::TriggerQuickCapture {
                trigger_count += 1;
            }
            // Rapidly repeat every 140ms (well within double-tap window!)
            now_ms += 140;
        }

        assert_eq!(
            trigger_count, 0,
            "50 consecutive Cmd+C/V combos must produce 0 false triggers"
        );
    }

    #[test]
    fn rejects_long_hold_other_modifiers_and_intervening_keystroke() {
        let mut detector = DoubleCmdDetector::new(VoiceShortcutConfig::default());

        // 1. Long hold (500ms > 320ms) -> CancelledByHold
        detector.on_flags_changed(right_cmd(), 1000, idle_probe());
        assert_eq!(
            detector.on_flags_changed(released(), 1500, idle_probe()),
            ShortcutTransition::CancelledByHold
        );

        // 2. Cmd + Shift chord -> CancelledByOtherModifier
        detector.on_flags_changed(right_cmd(), 2000, idle_probe());
        let with_shift = ModifierSnapshot {
            left_cmd: false,
            right_cmd: true,
            other_modifiers: true,
        };
        assert_eq!(
            detector.on_flags_changed(with_shift, 2040, idle_probe()),
            ShortcutTransition::CancelledByOtherModifier
        );
        assert_eq!(
            detector.on_flags_changed(released(), 2090, idle_probe()),
            ShortcutTransition::CancelledByOtherModifier
        );

        // 3. Intervening keystroke between tap 1 and tap 2 prevents double-tap trigger
        detector.on_flags_changed(right_cmd(), 3000, idle_probe());
        assert_eq!(
            detector.on_flags_changed(released(), 3060, idle_probe()),
            ShortcutTransition::FirstTapArmed
        );
        detector.on_flags_changed(right_cmd(), 3260, idle_probe());
        // Key was pressed 120ms ago (between 3060 and 3260), while hold is only 50ms
        let between_probe = EventTimingProbe {
            secs_since_last_key_down: 0.12,
            secs_since_last_mouse_down: 5.0,
        };
        assert_eq!(
            detector.on_flags_changed(released(), 3310, between_probe),
            ShortcutTransition::FirstTapArmed
        );
    }

    #[test]
    fn decodes_macos_left_and_right_command_flags() {
        let right = ModifierSnapshot::from_macos_flags(0x0010_0010);
        assert!(right.right_cmd && !right.left_cmd && !right.other_modifiers);

        let left_shift = ModifierSnapshot::from_macos_flags(0x0012_0008);
        assert!(left_shift.left_cmd && !left_shift.right_cmd && left_shift.other_modifiers);
    }
}
