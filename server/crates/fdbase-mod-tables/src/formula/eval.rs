//! Pure Rust AST evaluator and built-in function library for Structured Table formulas.

use chrono::{NaiveDate, Utc};
use serde_json::{Number, Value};

use super::{
    BinaryOp, Expr, FormulaError, MAX_FORMULA_DEPTH, UnaryOp, validate_function_signature,
};

// ============================================================================
// Evaluator
// ============================================================================

pub(super) fn eval_expr(expr: &Expr, row: &Value, depth: usize) -> Result<Value, FormulaError> {
    if depth > MAX_FORMULA_DEPTH {
        return Err(FormulaError::MaxDepthExceeded);
    }
    match expr {
        Expr::Literal(v) => Ok(v.clone()),
        Expr::FieldRef(name) => Ok(row
            .as_object()
            .and_then(|map| map.get(name))
            .cloned()
            .unwrap_or(Value::Null)),
        Expr::Unary { op, expr } => {
            let val = eval_expr(expr, row, depth + 1)?;
            match op {
                UnaryOp::Neg => f64_to_json_number(-to_number(&val)),
                UnaryOp::Pos => f64_to_json_number(to_number(&val)),
                UnaryOp::Not => Ok(Value::Bool(!is_truthy(&val))),
            }
        }
        Expr::Binary { op, left, right } => {
            let lhs = eval_expr(left, row, depth)?;
            let rhs = eval_expr(right, row, depth)?;
            eval_binary(*op, &lhs, &rhs)
        }
        Expr::Call { name, args } => eval_call(name, args, row, depth + 1),
    }
}

fn eval_binary(op: BinaryOp, lhs: &Value, rhs: &Value) -> Result<Value, FormulaError> {
    match op {
        BinaryOp::Add => {
            if let (Value::String(a), Value::String(b)) = (lhs, rhs) {
                return Ok(Value::String(format!("{a}{b}")));
            }
            f64_to_json_number(to_number(lhs) + to_number(rhs))
        }
        BinaryOp::Sub => f64_to_json_number(to_number(lhs) - to_number(rhs)),
        BinaryOp::Mul => f64_to_json_number(to_number(lhs) * to_number(rhs)),
        BinaryOp::Div => {
            let denom = to_number(rhs);
            if denom == 0.0 || !denom.is_finite() {
                return Err(FormulaError::DivisionByZero);
            }
            f64_to_json_number(to_number(lhs) / denom)
        }
        BinaryOp::Eq => Ok(Value::Bool(values_equal(lhs, rhs))),
        BinaryOp::Neq => Ok(Value::Bool(!values_equal(lhs, rhs))),
        BinaryOp::Gt => Ok(Value::Bool(
            compare_ordered(lhs, rhs).is_some_and(|o| o.is_gt()),
        )),
        BinaryOp::Gte => Ok(Value::Bool(
            compare_ordered(lhs, rhs).is_some_and(|o| o.is_ge()),
        )),
        BinaryOp::Lt => Ok(Value::Bool(
            compare_ordered(lhs, rhs).is_some_and(|o| o.is_lt()),
        )),
        BinaryOp::Lte => Ok(Value::Bool(
            compare_ordered(lhs, rhs).is_some_and(|o| o.is_le()),
        )),
    }
}

fn eval_call(name: &str, args: &[Expr], row: &Value, depth: usize) -> Result<Value, FormulaError> {
    validate_function_signature(name, args.len())?;
    let upper = name.to_ascii_uppercase();
    match upper.as_str() {
        "IF" => {
            let cond_expr = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "3",
                got: args.len(),
            })?;
            let then_expr = args.get(1).ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "3",
                got: args.len(),
            })?;
            let else_expr = args.get(2).ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "3",
                got: args.len(),
            })?;
            let cond = eval_expr(cond_expr, row, depth)?;
            if is_truthy(&cond) {
                eval_expr(then_expr, row, depth)
            } else {
                eval_expr(else_expr, row, depth)
            }
        }
        "ROUND" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1 or 2",
                got: args.len(),
            })?;
            let n = to_number(&eval_expr(first, row, depth)?);
            let digits = match args.get(1) {
                Some(d_expr) => to_number(&eval_expr(d_expr, row, depth)?).trunc() as i32,
                None => 0,
            };
            let clamped = digits.clamp(0, 12);
            let factor = 10_f64.powi(clamped);
            let rounded = (n * factor).round() / factor;
            f64_to_json_number(rounded)
        }
        "LEN" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            let len = match val {
                Value::Null => 0_usize,
                Value::String(s) => s.chars().count(),
                Value::Array(arr) => arr.len(),
                other => value_to_display_string(&other).chars().count(),
            };
            Ok(Value::from(len as i64))
        }
        "CONCAT" => {
            let mut out = String::new();
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                out.push_str(&value_to_display_string(&val));
            }
            Ok(Value::String(out))
        }
        "COALESCE" => {
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                if !val.is_null() {
                    return Ok(val);
                }
            }
            Ok(Value::Null)
        }
        "SUM" => {
            let mut total = 0.0_f64;
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                accumulate_sum(&val, &mut total);
            }
            f64_to_json_number(total)
        }
        "ABS" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            f64_to_json_number(to_number(&val).abs())
        }
        "AND" => {
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                if !is_truthy(&val) {
                    return Ok(Value::Bool(false));
                }
            }
            Ok(Value::Bool(true))
        }
        "OR" => {
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                if is_truthy(&val) {
                    return Ok(Value::Bool(true));
                }
            }
            Ok(Value::Bool(false))
        }
        "NOT" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            Ok(Value::Bool(!is_truthy(&val)))
        }
        "LOWER" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            Ok(Value::String(value_to_display_string(&val).to_lowercase()))
        }
        "UPPER" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            Ok(Value::String(value_to_display_string(&val).to_uppercase()))
        }
        "TRIM" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "1",
                got: args.len(),
            })?;
            let val = eval_expr(first, row, depth)?;
            Ok(Value::String(
                value_to_display_string(&val).trim().to_string(),
            ))
        }
        "CONTAINS" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "2",
                got: args.len(),
            })?;
            let second = args.get(1).ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "2",
                got: args.len(),
            })?;
            let haystack = eval_expr(first, row, depth)?;
            let needle = eval_expr(second, row, depth)?;
            let matched = match haystack {
                Value::Null => false,
                Value::Array(items) => items.iter().any(|item| values_equal(item, &needle)),
                other => {
                    value_to_display_string(&other).contains(&value_to_display_string(&needle))
                }
            };
            Ok(Value::Bool(matched))
        }
        "MIN" => {
            let mut nums = Vec::new();
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                collect_numeric_values(&val, &mut nums);
            }
            match nums.into_iter().reduce(f64::min) {
                Some(min) => f64_to_json_number(min),
                None => Ok(Value::Null),
            }
        }
        "MAX" => {
            let mut nums = Vec::new();
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                collect_numeric_values(&val, &mut nums);
            }
            match nums.into_iter().reduce(f64::max) {
                Some(max) => f64_to_json_number(max),
                None => Ok(Value::Null),
            }
        }
        "AVG" => {
            let mut nums = Vec::new();
            for arg in args {
                let val = eval_expr(arg, row, depth)?;
                collect_numeric_values(&val, &mut nums);
            }
            if nums.is_empty() {
                return Ok(Value::Null);
            }
            let sum: f64 = nums.iter().sum();
            f64_to_json_number(sum / (nums.len() as f64))
        }
        "TODAY" => Ok(Value::String(Utc::now().format("%Y-%m-%d").to_string())),
        "DAYS_BETWEEN" => {
            let first = args.first().ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "2",
                got: args.len(),
            })?;
            let second = args.get(1).ok_or_else(|| FormulaError::InvalidArity {
                func: name.to_string(),
                expected: "2",
                got: args.len(),
            })?;
            let start_val = eval_expr(first, row, depth)?;
            let end_val = eval_expr(second, row, depth)?;
            let Some(start_str) = extract_formula_date_str(&start_val) else {
                return Ok(Value::Null);
            };
            let Some(end_str) = extract_formula_date_str(&end_val) else {
                return Ok(Value::Null);
            };
            let start_date = parse_formula_naive_date(start_str)?;
            let end_date = parse_formula_naive_date(end_str)?;
            Ok(Value::from((end_date - start_date).num_days()))
        }
        _ => Err(FormulaError::UnknownFunction(name.to_string())),
    }
}

fn collect_numeric_values(val: &Value, out: &mut Vec<f64>) {
    match val {
        Value::Array(items) => {
            for item in items {
                collect_numeric_values(item, out);
            }
        }
        Value::Null => {}
        Value::Number(n) => {
            if let Some(x) = n.as_f64().filter(|x| x.is_finite()) {
                out.push(x);
            }
        }
        Value::String(s) => {
            if let Ok(x) = s.trim().parse::<f64>()
                && x.is_finite()
            {
                out.push(x);
            }
        }
        Value::Bool(b) => out.push(if *b { 1.0 } else { 0.0 }),
        Value::Object(_) => {}
    }
}

fn extract_formula_date_str(val: &Value) -> Option<&str> {
    match val {
        Value::Null => None,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        }
        Value::Object(map) => map
            .get("start")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

fn parse_formula_naive_date(raw: &str) -> Result<NaiveDate, FormulaError> {
    let bytes = raw.as_bytes();
    if bytes.len() < 10
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || bytes[4] != b'-'
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || bytes[7] != b'-'
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return Err(FormulaError::InvalidArgument(format!(
            "expected YYYY-MM-DD date, got '{raw}'"
        )));
    }
    NaiveDate::parse_from_str(&raw[..10], "%Y-%m-%d")
        .map_err(|_| FormulaError::InvalidArgument(format!("invalid calendar date '{raw}'")))
}

fn accumulate_sum(val: &Value, total: &mut f64) {
    match val {
        Value::Array(items) => {
            for item in items {
                accumulate_sum(item, total);
            }
        }
        Value::Null => {}
        other => {
            *total += to_number(other);
        }
    }
}

fn to_number(val: &Value) -> f64 {
    match val {
        Value::Number(n) => n.as_f64().unwrap_or(0.0),
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .unwrap_or(0.0),
        Value::Null | Value::Array(_) | Value::Object(_) => 0.0,
    }
}

fn as_strict_f64(val: &Value) -> Option<f64> {
    val.as_f64().filter(|n| n.is_finite())
}

fn is_truthy(val: &Value) -> bool {
    match val {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|v| v != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(arr) => !arr.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

fn values_equal(lhs: &Value, rhs: &Value) -> bool {
    if let (Some(a), Some(b)) = (as_strict_f64(lhs), as_strict_f64(rhs)) {
        return (a - b).abs() <= f64::EPSILON;
    }
    lhs == rhs
}

fn compare_ordered(lhs: &Value, rhs: &Value) -> Option<std::cmp::Ordering> {
    if lhs.is_null() || rhs.is_null() {
        return None;
    }
    if let (Some(a), Some(b)) = (as_strict_f64(lhs), as_strict_f64(rhs)) {
        return a.partial_cmp(&b);
    }
    if let (Value::String(a), Value::String(b)) = (lhs, rhs) {
        return Some(a.cmp(b));
    }
    None
}

fn value_to_display_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(value_to_display_string)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => val.to_string(),
    }
}

pub(crate) fn f64_to_json_number(n: f64) -> Result<Value, FormulaError> {
    if !n.is_finite() {
        return Err(FormulaError::NonFiniteNumber);
    }
    let normalized = if n == 0.0 { 0.0 } else { n };
    if normalized.fract() == 0.0
        && normalized >= (i64::MIN as f64)
        && normalized <= (i64::MAX as f64)
    {
        return Ok(Value::from(normalized as i64));
    }
    Number::from_f64(normalized)
        .map(Value::Number)
        .ok_or(FormulaError::NonFiniteNumber)
}
