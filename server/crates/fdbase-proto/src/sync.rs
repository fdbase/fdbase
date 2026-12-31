use std::sync::{Mutex, MutexGuard};

/// Recovers poisoned `std::sync::Mutex` locks so a panicking worker cannot poison the daemon.
pub trait LockExt<T> {
    fn locked(&self) -> MutexGuard<'_, T>;
}

impl<T> LockExt<T> for Mutex<T> {
    fn locked(&self) -> MutexGuard<'_, T> {
        // reason: canonical poison-recovering wrapper for std::sync::Mutex::lock
        #[allow(clippy::disallowed_methods)]
        self.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::LockExt;

    #[test]
    fn locked_recovers_data_after_panicking_thread_poisons_mutex() {
        let shared = Arc::new(Mutex::new(vec!["initial".to_string()]));
        let worker_shared = Arc::clone(&shared);

        let handle = std::thread::spawn(move || {
            let mut guard = worker_shared.locked();
            guard.push("before-panic".to_string());
            panic!("intentional panic while holding mutex");
        });

        assert!(handle.join().is_err());
        assert!(shared.is_poisoned());

        let guard = shared.locked();
        assert_eq!(
            *guard,
            vec!["initial".to_string(), "before-panic".to_string()]
        );
    }
}
