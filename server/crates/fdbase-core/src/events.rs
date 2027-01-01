//! In-process broadcast event bus for realtime SSE system events with monotonic
//! revision sequencing, zero-I/O `emit_lock` ordering, and bounded replay ring.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use fdbase_proto::LockExt;
use fdbase_proto::dto::events::{SequencedEvent, SystemEvent};
use tokio::sync::broadcast;

/// Default broadcast channel capacity for system events.
pub const DEFAULT_EVENT_BUS_CAPACITY: usize = 512;

/// Default replay ring buffer capacity for `?since=<rev>` / `Last-Event-ID` resume.
pub const DEFAULT_REPLAY_RING_CAPACITY: usize = 512;

/// Outcome of subscribing to the event bus from an optional client revision cursor.
#[derive(Debug)]
pub enum ReplayDecision {
    /// Client can catch up cleanly by emitting `missed` in order before listening to `rx`.
    Replay {
        boot_id: uuid::Uuid,
        missed: Vec<SequencedEvent>,
        rx: broadcast::Receiver<SequencedEvent>,
        oldest_available_rev: u64,
        current_rev: u64,
    },
    /// Client cursor is out of window, ahead of server state, or mismatched `boot_id`.
    ResyncRequired {
        boot_id: uuid::Uuid,
        requested_since: u64,
        oldest_available_rev: u64,
        current_rev: u64,
        rx: broadcast::Receiver<SequencedEvent>,
    },
}

#[derive(Debug)]
struct EventRingState {
    current_rev: u64,
    ring: VecDeque<SequencedEvent>,
    ring_capacity: usize,
}

#[derive(Debug)]
struct EventBusInner {
    boot_id: uuid::Uuid,
    tx: broadcast::Sender<SequencedEvent>,
    /// Pure in-memory lock protecting monotonic `rev` assignment, replay ring push,
    /// and broadcast send. Never perform disk, database, or network I/O while holding it.
    emit_lock: Mutex<EventRingState>,
}

/// Sequenced broadcast event bus propagating [`SequencedEvent`] notifications to SSE subscribers.
#[derive(Debug, Clone)]
pub struct EventBus {
    inner: Arc<EventBusInner>,
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBus {
    /// Creates a new `EventBus` with the default channel and replay ring capacity (512).
    #[must_use]
    pub fn new() -> Self {
        Self::with_capacities(DEFAULT_EVENT_BUS_CAPACITY, DEFAULT_REPLAY_RING_CAPACITY)
    }

    /// Creates a new `EventBus` with the given capacity for both broadcast channel and replay ring.
    #[must_use]
    pub fn with_capacity(capacity: usize) -> Self {
        let cap = capacity.max(1);
        Self::with_capacities(cap, cap)
    }

    /// Creates a new `EventBus` with independent broadcast channel and replay ring capacities.
    #[must_use]
    pub fn with_capacities(channel_capacity: usize, ring_capacity: usize) -> Self {
        let chan_cap = channel_capacity.max(1);
        let ring_cap = ring_capacity.max(1);
        let (tx, _rx) = broadcast::channel(chan_cap);
        Self {
            inner: Arc::new(EventBusInner {
                boot_id: uuid::Uuid::new_v4(),
                tx,
                emit_lock: Mutex::new(EventRingState {
                    current_rev: 0,
                    ring: VecDeque::with_capacity(ring_cap),
                    ring_capacity: ring_cap,
                }),
            }),
        }
    }

    /// Returns the unique process boot ID generated when this `EventBus` started.
    #[must_use]
    pub fn boot_id(&self) -> uuid::Uuid {
        self.inner.boot_id
    }

    /// Atomically assigns the next monotonic `rev`, pushes the sequenced event into the
    /// bounded replay ring, and broadcasts it to all active subscribers under `emit_lock`.
    ///
    /// Returns the assigned [`SequencedEvent`] and the number of receivers that received it.
    pub fn publish_sequenced(&self, event: SystemEvent) -> (SequencedEvent, usize) {
        let mut state = self.inner.emit_lock.locked();
        state.current_rev = state.current_rev.saturating_add(1);
        let sequenced = SequencedEvent {
            rev: state.current_rev,
            event,
        };
        if state.ring.len() >= state.ring_capacity {
            state.ring.pop_front();
        }
        state.ring.push_back(sequenced.clone());
        let delivered = self.inner.tx.send(sequenced.clone()).unwrap_or(0);
        (sequenced, delivered)
    }

    /// Publishes an event to all active subscribers, assigning it the next monotonic `rev`.
    ///
    /// Returns the number of active receivers that received the event (0 if none).
    pub fn publish(&self, event: SystemEvent) -> usize {
        self.publish_sequenced(event).1
    }

    /// Returns the latest assigned revision number (`0` before any event has been published).
    #[must_use]
    pub fn current_rev(&self) -> u64 {
        self.inner.emit_lock.locked().current_rev
    }

    /// Atomically snapshots `(oldest_available_rev, current_rev)` from the replay ring.
    #[must_use]
    pub fn rev_window(&self) -> (u64, u64) {
        let state = self.inner.emit_lock.locked();
        let oldest = state.ring.front().map_or(0, |ev| ev.rev);
        (oldest, state.current_rev)
    }

    /// Subscribes to future sequenced events published on this bus.
    #[must_use]
    pub fn subscribe(&self) -> broadcast::Receiver<SequencedEvent> {
        self.inner.tx.subscribe()
    }

    /// Atomically subscribes to live events and computes the replay catch-up window under
    /// `emit_lock`, eliminating any race between reading the ring and registering `rx`.
    #[must_use]
    pub fn subscribe_since(&self, since: Option<u64>) -> ReplayDecision {
        self.subscribe_since_with_boot(since, None)
    }

    /// Atomically subscribes to live events with optional `boot_id` verification.
    ///
    /// If `client_boot_id` is supplied and differs from [`Self::boot_id`], immediately returns
    /// [`ReplayDecision::ResyncRequired`] even when `since <= current_rev`, preventing silent
    /// event loss across server restarts.
    #[must_use]
    pub fn subscribe_since_with_boot(
        &self,
        since: Option<u64>,
        client_boot_id: Option<uuid::Uuid>,
    ) -> ReplayDecision {
        let state = self.inner.emit_lock.locked();
        let rx = self.inner.tx.subscribe();
        let boot_id = self.inner.boot_id;
        let current_rev = state.current_rev;
        let oldest_available_rev = state.ring.front().map_or(0, |ev| ev.rev);

        if let Some(expected_boot_id) = client_boot_id
            && expected_boot_id != boot_id
        {
            return ReplayDecision::ResyncRequired {
                boot_id,
                requested_since: since.unwrap_or(0),
                oldest_available_rev,
                current_rev,
                rx,
            };
        }

        let Some(requested_since) = since else {
            return ReplayDecision::Replay {
                boot_id,
                missed: Vec::new(),
                rx,
                oldest_available_rev,
                current_rev,
            };
        };

        if requested_since == current_rev {
            return ReplayDecision::Replay {
                boot_id,
                missed: Vec::new(),
                rx,
                oldest_available_rev,
                current_rev,
            };
        }

        if requested_since > current_rev {
            return ReplayDecision::ResyncRequired {
                boot_id,
                requested_since,
                oldest_available_rev,
                current_rev,
                rx,
            };
        }

        if state.ring.is_empty() || requested_since.saturating_add(1) < oldest_available_rev {
            return ReplayDecision::ResyncRequired {
                boot_id,
                requested_since,
                oldest_available_rev,
                current_rev,
                rx,
            };
        }

        let missed = state
            .ring
            .iter()
            .filter(|ev| ev.rev > requested_since)
            .cloned()
            .collect();

        ReplayDecision::Replay {
            boot_id,
            missed,
            rx,
            oldest_available_rev,
            current_rev,
        }
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use tokio::task::JoinSet;

    use super::*;

    #[tokio::test]
    async fn broadcasts_events_to_multiple_subscribers() -> Result<(), Box<dyn std::error::Error>> {
        let bus = EventBus::new();
        assert_eq!(bus.current_rev(), 0);
        let mut rx1 = bus.subscribe();
        let mut rx2 = bus.subscribe();

        let ev = SystemEvent::UpdateAvailable {
            version: "0.2.0".to_string(),
        };
        let (seq1, delivered) = bus.publish_sequenced(ev.clone());
        assert_eq!(delivered, 2);
        assert_eq!(seq1.rev, 1);
        assert_eq!(bus.current_rev(), 1);

        assert_eq!(rx1.recv().await?, seq1);
        assert_eq!(rx2.recv().await?, seq1);

        let hb = SystemEvent::Heartbeat {
            timestamp: Utc::now(),
        };
        assert_eq!(bus.publish(hb.clone()), 2);
        let r1 = rx1.recv().await?;
        let r2 = rx2.recv().await?;
        assert_eq!(r1.rev, 2);
        assert_eq!(r1.event, hb);
        assert_eq!(r2, r1);
        Ok(())
    }

    #[test]
    fn publish_without_subscribers_succeeds_with_zero_deliveries() {
        let bus = EventBus::new();
        let count = bus.publish(SystemEvent::UpdateAvailable {
            version: "0.2.1".to_string(),
        });
        assert_eq!(count, 0);
        assert_eq!(bus.current_rev(), 1);
    }

    #[tokio::test]
    async fn concurrent_publishers_preserve_strict_monotonic_rev_order()
    -> Result<(), Box<dyn std::error::Error>> {
        let bus = EventBus::with_capacity(256);
        let mut rx = bus.subscribe();

        let mut tasks = JoinSet::new();
        for worker in 0..20usize {
            let bus_clone = bus.clone();
            tasks.spawn(async move {
                for step in 0..5usize {
                    bus_clone.publish(SystemEvent::UpdateAvailable {
                        version: format!("w{worker}-s{step}"),
                    });
                }
            });
        }

        while let Some(res) = tasks.join_next().await {
            res?;
        }

        assert_eq!(bus.current_rev(), 100);

        let mut received = Vec::with_capacity(100);
        for expected_rev in 1..=100u64 {
            let ev = rx.recv().await?;
            assert_eq!(ev.rev, expected_rev);
            received.push(ev);
        }

        match bus.subscribe_since(Some(0)) {
            ReplayDecision::Replay {
                missed,
                current_rev,
                ..
            } => {
                assert_eq!(current_rev, 100);
                assert_eq!(missed, received);
            }
            ReplayDecision::ResyncRequired { .. } => {
                return Err("expected full replay from rev 0".into());
            }
        }
        Ok(())
    }

    #[test]
    fn subscribe_since_replays_exact_30_missed_events() -> Result<(), Box<dyn std::error::Error>> {
        let bus = EventBus::new();
        for i in 1..=50u64 {
            bus.publish(SystemEvent::UpdateAvailable {
                version: format!("v{i}"),
            });
        }

        match bus.subscribe_since(Some(20)) {
            ReplayDecision::Replay {
                missed,
                current_rev,
                ..
            } => {
                assert_eq!(current_rev, 50);
                assert_eq!(missed.len(), 30);
                for (idx, ev) in missed.iter().enumerate() {
                    let expected_rev = 21 + idx as u64;
                    assert_eq!(ev.rev, expected_rev);
                    assert_eq!(
                        ev.event,
                        SystemEvent::UpdateAvailable {
                            version: format!("v{expected_rev}"),
                        }
                    );
                }
            }
            ReplayDecision::ResyncRequired { .. } => {
                return Err("expected exact 30-event replay".into());
            }
        }
        Ok(())
    }

    #[test]
    fn subscribe_since_returns_resync_when_window_overflowed()
    -> Result<(), Box<dyn std::error::Error>> {
        let bus = EventBus::with_capacity(8);
        for i in 1..=20u64 {
            bus.publish(SystemEvent::UpdateAvailable {
                version: format!("v{i}"),
            });
        }

        // Ring holds revs 13..=20; requesting since=3 must trigger ResyncRequired.
        match bus.subscribe_since(Some(3)) {
            ReplayDecision::ResyncRequired {
                requested_since,
                oldest_available_rev,
                current_rev,
                ..
            } => {
                assert_eq!(requested_since, 3);
                assert_eq!(oldest_available_rev, 13);
                assert_eq!(current_rev, 20);
            }
            ReplayDecision::Replay { .. } => {
                return Err("expected ResyncRequired when cursor fell behind ring".into());
            }
        }

        // Boundary check: since=12 is immediately before oldest=13, so all 8 buffered events replay.
        match bus.subscribe_since(Some(12)) {
            ReplayDecision::Replay {
                missed,
                current_rev,
                ..
            } => {
                assert_eq!(current_rev, 20);
                assert_eq!(missed.len(), 8);
                assert_eq!(missed.first().map(|e| e.rev), Some(13));
                assert_eq!(missed.last().map(|e| e.rev), Some(20));
            }
            ReplayDecision::ResyncRequired { .. } => {
                return Err("expected exact boundary replay for since=12".into());
            }
        }
        Ok(())
    }

    #[test]
    fn subscribe_since_returns_resync_after_server_restart_wraparound()
    -> Result<(), Box<dyn std::error::Error>> {
        let bus = EventBus::new();
        for i in 1..=5u64 {
            bus.publish(SystemEvent::UpdateAvailable {
                version: format!("v{i}"),
            });
        }

        match bus.subscribe_since(Some(999)) {
            ReplayDecision::ResyncRequired {
                requested_since,
                oldest_available_rev,
                current_rev,
                ..
            } => {
                assert_eq!(requested_since, 999);
                assert_eq!(oldest_available_rev, 1);
                assert_eq!(current_rev, 5);
            }
            ReplayDecision::Replay { .. } => {
                return Err("expected ResyncRequired when client rev exceeds server rev".into());
            }
        }
        Ok(())
    }

    #[test]
    fn boot_id_mismatch_triggers_resync_even_when_since_below_current_rev()
    -> Result<(), Box<dyn std::error::Error>> {
        let old_bus = EventBus::new();
        let new_bus = EventBus::new();
        assert_ne!(old_bus.boot_id(), new_bus.boot_id());

        // Server restarted and already emitted 80 new events while client still holds rev=50 from old boot.
        for i in 1..=80u64 {
            new_bus.publish(SystemEvent::UpdateAvailable {
                version: format!("post-restart-{i}"),
            });
        }

        match new_bus.subscribe_since_with_boot(Some(50), Some(old_bus.boot_id())) {
            ReplayDecision::ResyncRequired {
                boot_id,
                requested_since,
                oldest_available_rev,
                current_rev,
                ..
            } => {
                assert_eq!(boot_id, new_bus.boot_id());
                assert_eq!(requested_since, 50);
                assert_eq!(oldest_available_rev, 1);
                assert_eq!(current_rev, 80);
            }
            ReplayDecision::Replay { .. } => {
                return Err("expected ResyncRequired on boot_id mismatch".into());
            }
        }

        // Reconnecting with the new boot_id and synced current_rev=80 must replay cleanly with zero resync.
        match new_bus.subscribe_since_with_boot(Some(80), Some(new_bus.boot_id())) {
            ReplayDecision::Replay {
                boot_id,
                missed,
                current_rev,
                ..
            } => {
                assert_eq!(boot_id, new_bus.boot_id());
                assert_eq!(current_rev, 80);
                assert!(missed.is_empty());
            }
            ReplayDecision::ResyncRequired { .. } => {
                return Err("expected clean Replay after adopting new boot_id".into());
            }
        }
        Ok(())
    }
}
