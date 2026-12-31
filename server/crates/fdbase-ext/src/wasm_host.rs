//! Sandboxed Wasmtime execution host enforcing CPU fuel and linear memory hard limits.

use fdbase_proto::AppError;
use fdbase_proto::serde_json::{self, Value};
use wasmtime::{
    Config, Engine, Instance, Module, Store, StoreLimits, StoreLimitsBuilder, Trap, Val,
};

/// Default CPU fuel budget for sandboxed Wasm execution.
pub const DEFAULT_MAX_FUEL: u64 = 1_000_000;
/// Default maximum linear memory (16 MiB) permitted for a sandboxed Wasm instance.
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 16 * 1024 * 1024;

/// Resource limits enforced on every Wasm sandbox invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WasmLimits {
    /// Maximum Wasmtime fuel units before trapping with `AppError::RateLimited`.
    pub max_fuel: u64,
    /// Hard ceiling in bytes for linear memory allocation and `memory.grow`.
    pub max_memory_bytes: usize,
}

impl Default for WasmLimits {
    fn default() -> Self {
        Self {
            max_fuel: DEFAULT_MAX_FUEL,
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
        }
    }
}

struct SandboxState {
    limits: StoreLimits,
}

/// Sandboxed Wasmtime host configured with fuel metering and linear memory limits.
pub struct WasmSandbox {
    engine: Engine,
}

impl std::fmt::Debug for WasmSandbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WasmSandbox").finish_non_exhaustive()
    }
}

impl WasmSandbox {
    /// Constructs a new [`WasmSandbox`] with fuel consumption enabled.
    pub fn new() -> Result<Self, AppError> {
        let mut config = Config::new();
        config.consume_fuel(true);
        let engine = Engine::new(&config).map_err(|err| {
            AppError::Internal(format!("failed initializing wasmtime engine: {err}"))
        })?;
        Ok(Self { engine })
    }

    /// Compiles Wasm or WAT bytes and invokes an exported `i32`-returning function under `limits`.
    pub fn call_i32_fn(
        &self,
        wasm_bytes: &[u8],
        fn_name: &str,
        args: &[i32],
        limits: WasmLimits,
    ) -> Result<i32, AppError> {
        let (mut store, instance) = self.instantiate(wasm_bytes, limits)?;
        let func = instance.get_func(&mut store, fn_name).ok_or_else(|| {
            AppError::NotFound(format!("wasm export function '{fn_name}' not found"))
        })?;

        let wasm_args: Vec<Val> = args.iter().copied().map(Val::I32).collect();
        let mut results = [Val::I32(0)];
        func.call(&mut store, &wasm_args, &mut results)
            .map_err(|err| map_wasm_error("execution failed", &err))?;

        results[0].i32().ok_or_else(|| {
            AppError::BadRequest(format!(
                "wasm function '{fn_name}' did not return an i32 value"
            ))
        })
    }

    /// Invokes a JSON plugin function using the standard linear-memory ABI:
    /// - Exported `"memory"` (`Memory`)
    /// - Exported `"alloc"` (`(i32) -> i32`) to allocate input buffer in guest linear memory
    /// - Exported `fn_name` (`(i32, i32) -> i64`) returning packed `(out_ptr << 32) | out_len`
    ///   pointing to UTF-8 JSON bytes in guest linear memory.
    pub fn call_json_plugin(
        &self,
        wasm_bytes: &[u8],
        fn_name: &str,
        input: &Value,
        limits: WasmLimits,
    ) -> Result<Value, AppError> {
        let (mut store, instance) = self.instantiate(wasm_bytes, limits)?;

        let memory = instance
            .get_memory(&mut store, "memory")
            .ok_or_else(|| AppError::BadRequest("wasm plugin missing 'memory' export".into()))?;

        let input_bytes = serde_json::to_vec(input).map_err(|err| {
            AppError::BadRequest(format!("failed serializing plugin input: {err}"))
        })?;
        let input_len = i32::try_from(input_bytes.len())
            .map_err(|_| AppError::BadRequest("wasm plugin input exceeds i32 length".into()))?;

        let input_ptr = if input_bytes.is_empty() {
            0
        } else {
            let alloc = instance
                .get_typed_func::<i32, i32>(&mut store, "alloc")
                .map_err(|err| {
                    AppError::BadRequest(format!(
                        "wasm plugin missing typed 'alloc(i32) -> i32' export: {err}"
                    ))
                })?;
            let ptr = alloc
                .call(&mut store, input_len)
                .map_err(|err| map_wasm_error("alloc failed", &err))?;
            let ptr_usize = usize::try_from(ptr).map_err(|_| {
                AppError::Forbidden("wasm plugin returned negative alloc pointer".into())
            })?;
            memory
                .write(&mut store, ptr_usize, &input_bytes)
                .map_err(|err| {
                    AppError::Forbidden(format!(
                        "wasm plugin input memory write out of bounds: {err}"
                    ))
                })?;
            ptr
        };

        let entry = instance
            .get_typed_func::<(i32, i32), i64>(&mut store, fn_name)
            .map_err(|err| {
                AppError::BadRequest(format!(
                    "wasm plugin missing typed '{fn_name}(i32, i32) -> i64' export: {err}"
                ))
            })?;

        let packed = entry
            .call(&mut store, (input_ptr, input_len))
            .map_err(|err| map_wasm_error("json plugin execution failed", &err))?;

        let packed_u64 = u64::from_ne_bytes(packed.to_ne_bytes());
        let out_ptr = usize::try_from(packed_u64 >> 32)
            .map_err(|_| AppError::Internal("wasm output pointer overflow".into()))?;
        let out_len = usize::try_from(packed_u64 & 0xFFFF_FFFF)
            .map_err(|_| AppError::Internal("wasm output length overflow".into()))?;

        let mem_data = memory.data(&store);
        let end = out_ptr
            .checked_add(out_len)
            .ok_or_else(|| AppError::Forbidden("wasm output slice overflow".into()))?;
        if end > mem_data.len() {
            return Err(AppError::Forbidden(
                "wasm plugin output pointer/length exceeds linear memory bounds".into(),
            ));
        }

        serde_json::from_slice(&mem_data[out_ptr..end]).map_err(|err| {
            AppError::BadRequest(format!("wasm plugin returned invalid JSON payload: {err}"))
        })
    }

    fn instantiate(
        &self,
        wasm_bytes: &[u8],
        limits: WasmLimits,
    ) -> Result<(Store<SandboxState>, Instance), AppError> {
        let module = Module::new(&self.engine, wasm_bytes)
            .map_err(|err| AppError::BadRequest(format!("invalid wasm module: {err}")))?;

        let store_limits = StoreLimitsBuilder::new()
            .memory_size(limits.max_memory_bytes)
            .build();
        let mut store = Store::new(
            &self.engine,
            SandboxState {
                limits: store_limits,
            },
        );
        store.limiter(|state| &mut state.limits);
        store
            .set_fuel(limits.max_fuel)
            .map_err(|err| AppError::Internal(format!("failed setting wasm fuel: {err}")))?;

        let instance = Instance::new(&mut store, &module, &[])
            .map_err(|err| map_wasm_error("instantiation failed", &err))?;

        Ok((store, instance))
    }
}

fn map_wasm_error(context: &str, err: &wasmtime::Error) -> AppError {
    if let Some(trap) = err.downcast_ref::<Trap>() {
        return match trap {
            Trap::OutOfFuel => {
                AppError::RateLimited(format!("wasm {context}: CPU fuel limit exhausted"))
            }
            Trap::UnreachableCodeReached => AppError::Forbidden(format!(
                "wasm {context}: trapped on unreachable instruction"
            )),
            other => AppError::Forbidden(format!("wasm {context}: trapped ({other})")),
        };
    }

    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    if lower.contains("fuel") {
        return AppError::RateLimited(format!("wasm {context}: {msg}"));
    }
    if lower.contains("memory") || lower.contains("limit") || lower.contains("resource") {
        return AppError::Forbidden(format!("wasm {context}: memory limit exceeded ({msg})"));
    }

    AppError::Internal(format!("wasm {context}: {msg}"))
}

#[cfg(test)]
mod tests {
    use fdbase_proto::serde_json::json;

    use super::*;

    #[test]
    fn valid_wat_function_executes_and_returns_exact_result()
    -> Result<(), Box<dyn std::error::Error>> {
        let sandbox = WasmSandbox::new()?;
        let wat = br#"
            (module
              (func (export "add") (param i32 i32) (result i32)
                local.get 0
                local.get 1
                i32.add))
        "#;

        let result = sandbox.call_i32_fn(wat, "add", &[19, 23], WasmLimits::default())?;
        assert_eq!(result, 42);
        Ok(())
    }

    #[test]
    fn infinite_loop_wat_traps_cleanly_on_fuel_exhaustion() -> Result<(), Box<dyn std::error::Error>>
    {
        let sandbox = WasmSandbox::new()?;
        let wat = br#"
            (module
              (func (export "spin") (result i32)
                (loop $inf
                  br $inf)
                i32.const 0))
        "#;

        let limits = WasmLimits {
            max_fuel: 5_000,
            max_memory_bytes: 1024 * 1024,
        };
        let err = sandbox.call_i32_fn(wat, "spin", &[], limits);
        assert!(
            matches!(err, Err(AppError::RateLimited(_))),
            "expected RateLimited on fuel exhaustion, got {err:?}"
        );
        Ok(())
    }

    #[test]
    fn memory_bomb_wat_rejected_cleanly() -> Result<(), Box<dyn std::error::Error>> {
        let sandbox = WasmSandbox::new()?;
        let limits = WasmLimits {
            max_fuel: 100_000,
            max_memory_bytes: 2 * 65_536, // 128 KiB (2 Wasm pages)
        };

        // Case 1: Declaring initial memory beyond max_memory_bytes is rejected at instantiation.
        let initial_bomb = br#"
            (module
              (memory (export "memory") 16)
              (func (export "run") (result i32)
                i32.const 1))
        "#;
        let init_err = sandbox.call_i32_fn(initial_bomb, "run", &[], limits);
        assert!(
            matches!(init_err, Err(AppError::Forbidden(_))),
            "expected Forbidden for oversized initial memory, got {init_err:?}"
        );

        // Case 2: Attempting `memory.grow` past max_memory_bytes is denied by StoreLimits (-1)
        // and traps cleanly when the module expects allocation to succeed.
        let grow_bomb = br#"
            (module
              (memory (export "memory") 1)
              (func (export "grow_too_much") (result i32)
                (if (i32.eq (memory.grow (i32.const 10)) (i32.const -1))
                  (then (unreachable)))
                i32.const 0))
        "#;
        let grow_err = sandbox.call_i32_fn(grow_bomb, "grow_too_much", &[], limits);
        assert!(
            matches!(grow_err, Err(AppError::Forbidden(_))),
            "expected Forbidden when memory.grow exceeds limit, got {grow_err:?}"
        );

        // Also confirm raw `memory.grow` returns -1 without crashing the host.
        let grow_check = br#"
            (module
              (memory (export "memory") 1)
              (func (export "try_grow") (result i32)
                (memory.grow (i32.const 10))))
        "#;
        let grow_rc = sandbox.call_i32_fn(grow_check, "try_grow", &[], limits)?;
        assert_eq!(grow_rc, -1);
        Ok(())
    }

    #[test]
    fn json_plugin_roundtrip_via_linear_memory() -> Result<(), Box<dyn std::error::Error>> {
        let sandbox = WasmSandbox::new()?;
        // Echoes the input JSON buffer directly back via packed (ptr << 32) | len.
        let wat = br#"
            (module
              (memory (export "memory") 1)
              (func (export "alloc") (param $len i32) (result i32)
                i32.const 1024)
              (func (export "handle") (param $ptr i32) (param $len i32) (result i64)
                (i64.or
                  (i64.shl (i64.extend_i32_u (local.get $ptr)) (i64.const 32))
                  (i64.extend_i32_u (local.get $len)))))
        "#;

        let input = json!({"plugin": "wasm-echo", "value": 99});
        let output = sandbox.call_json_plugin(wat, "handle", &input, WasmLimits::default())?;
        assert_eq!(output, input);
        Ok(())
    }
}
