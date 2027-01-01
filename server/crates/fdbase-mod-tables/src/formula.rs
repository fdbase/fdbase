//! Pure Rust safe formula parser and evaluator for Structured Tables (`W20`).
//!
//! Supports `{Field}` references, arithmetic (`+ - * /`), parentheses, comparisons
//! (`== != > >= < <=`), boolean/null/string/number literals, and built-in functions
//! (`IF`, `ROUND`, `LEN`, `CONCAT`, `COALESCE`, `SUM`, `ABS`).
//!
//! Strictly guards against division by zero, non-finite IEEE-754 values, expression length,
//! token count, and recursion depth. Contains zero `.unwrap()` / `.expect()` calls.

use std::fmt;

use fdbase_proto::AppError;
use serde_json::{Number, Value};

/// Maximum accepted formula source length in bytes.
pub const MAX_FORMULA_LEN: usize = 2048;
/// Maximum number of lexer tokens permitted in a single formula.
pub const MAX_FORMULA_TOKENS: usize = 512;
/// Maximum AST / evaluation recursion depth.
pub const MAX_FORMULA_DEPTH: usize = 32;

/// Typed formula parsing and evaluation errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FormulaError {
    EmptyExpression,
    ExpressionTooLong,
    TooManyTokens,
    MaxDepthExceeded,
    UnterminatedString,
    UnterminatedFieldRef,
    InvalidNumber(String),
    UnexpectedToken(String),
    UnknownFunction(String),
    InvalidArity {
        func: String,
        expected: &'static str,
        got: usize,
    },
    DivisionByZero,
    NonFiniteNumber,
}

impl fmt::Display for FormulaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EmptyExpression => write!(f, "formula expression must not be empty"),
            Self::ExpressionTooLong => {
                write!(f, "formula expression exceeds {MAX_FORMULA_LEN} bytes")
            }
            Self::TooManyTokens => {
                write!(f, "formula expression exceeds {MAX_FORMULA_TOKENS} tokens")
            }
            Self::MaxDepthExceeded => {
                write!(
                    f,
                    "formula expression exceeds max nesting depth ({MAX_FORMULA_DEPTH})"
                )
            }
            Self::UnterminatedString => write!(f, "unterminated string literal in formula"),
            Self::UnterminatedFieldRef => write!(f, "unterminated field reference '{{...}}'"),
            Self::InvalidNumber(raw) => write!(f, "invalid numeric literal '{raw}'"),
            Self::UnexpectedToken(msg) => write!(f, "unexpected token in formula: {msg}"),
            Self::UnknownFunction(name) => write!(f, "unknown formula function '{name}'"),
            Self::InvalidArity {
                func,
                expected,
                got,
            } => write!(
                f,
                "formula function '{func}' expects {expected} argument(s), got {got}"
            ),
            Self::DivisionByZero => write!(f, "division by zero in formula"),
            Self::NonFiniteNumber => write!(f, "formula produced non-finite number"),
        }
    }
}

impl std::error::Error for FormulaError {}

impl From<FormulaError> for AppError {
    fn from(err: FormulaError) -> Self {
        Self::BadRequest(err.to_string())
    }
}

/// Validates formula syntax, function names, arity, and nesting depth without evaluating.
pub fn validate_formula_syntax(expr: &str) -> Result<(), FormulaError> {
    let ast = parse_formula(expr)?;
    validate_ast(&ast, 0)
}

/// Safely evaluates a formula expression against a row JSON object (`Value::Object`).
///
/// Missing `{Field}` references evaluate to `Value::Null`. Division by zero, invalid syntax,
/// and excessive nesting return typed [`FormulaError`] variants without panicking.
pub fn evaluate_formula(expr: &str, row_values: &Value) -> Result<Value, FormulaError> {
    let ast = parse_formula(expr)?;
    eval_expr(&ast, row_values, 0)
}

/// Evaluates a formula and gracefully falls back to `Value::Null` on runtime errors
/// (e.g., division by zero on an incomplete row during table listing).
#[must_use]
pub fn evaluate_formula_lossy(expr: &str, row_values: &Value) -> Value {
    evaluate_formula(expr, row_values).unwrap_or(Value::Null)
}

// ============================================================================
// Lexer
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Number(f64),
    String(String),
    Bool(bool),
    Null,
    FieldRef(String),
    Ident(String),
    Plus,
    Minus,
    Star,
    Slash,
    EqEq,
    NotEq,
    Gt,
    Gte,
    Lt,
    Lte,
    Bang,
    LParen,
    RParen,
    Comma,
}

fn tokenize(input: &str) -> Result<Vec<Token>, FormulaError> {
    if input.len() > MAX_FORMULA_LEN {
        return Err(FormulaError::ExpressionTooLong);
    }
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(FormulaError::EmptyExpression);
    }

    let chars: Vec<char> = trimmed.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;

    while let Some(&ch) = chars.get(i) {
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if tokens.len() >= MAX_FORMULA_TOKENS {
            return Err(FormulaError::TooManyTokens);
        }

        match ch {
            '+' | '-' | '*' | '/' | '(' | ')' | ',' => {
                let tok = match ch {
                    '+' => Token::Plus,
                    '-' => Token::Minus,
                    '*' => Token::Star,
                    '/' => Token::Slash,
                    '(' => Token::LParen,
                    ')' => Token::RParen,
                    _ => Token::Comma,
                };
                tokens.push(tok);
                i += 1;
            }
            '=' => {
                if chars.get(i + 1) == Some(&'=') {
                    tokens.push(Token::EqEq);
                    i += 2;
                } else {
                    return Err(FormulaError::UnexpectedToken(
                        "expected '==' for equality comparison".to_string(),
                    ));
                }
            }
            '!' => {
                if chars.get(i + 1) == Some(&'=') {
                    tokens.push(Token::NotEq);
                    i += 2;
                } else {
                    tokens.push(Token::Bang);
                    i += 1;
                }
            }
            '>' => {
                if chars.get(i + 1) == Some(&'=') {
                    tokens.push(Token::Gte);
                    i += 2;
                } else {
                    tokens.push(Token::Gt);
                    i += 1;
                }
            }
            '<' => {
                if chars.get(i + 1) == Some(&'=') {
                    tokens.push(Token::Lte);
                    i += 2;
                } else {
                    tokens.push(Token::Lt);
                    i += 1;
                }
            }
            '{' => {
                i += 1;
                let mut field_name = String::new();
                let mut closed = false;
                while let Some(&c) = chars.get(i) {
                    if c == '}' {
                        closed = true;
                        i += 1;
                        break;
                    }
                    field_name.push(c);
                    i += 1;
                }
                if !closed {
                    return Err(FormulaError::UnterminatedFieldRef);
                }
                let cleaned = field_name.trim().to_string();
                if cleaned.is_empty() {
                    return Err(FormulaError::UnexpectedToken(
                        "empty field reference '{}'".to_string(),
                    ));
                }
                tokens.push(Token::FieldRef(cleaned));
            }
            '"' | '\'' => {
                let quote = ch;
                i += 1;
                let mut out = String::new();
                let mut closed = false;
                while let Some(&c) = chars.get(i) {
                    if c == '\\' {
                        i += 1;
                        let Some(&esc) = chars.get(i) else {
                            return Err(FormulaError::UnterminatedString);
                        };
                        match esc {
                            'n' => out.push('\n'),
                            't' => out.push('\t'),
                            'r' => out.push('\r'),
                            '\\' => out.push('\\'),
                            '"' => out.push('"'),
                            '\'' => out.push('\''),
                            other => out.push(other),
                        }
                        i += 1;
                    } else if c == quote {
                        closed = true;
                        i += 1;
                        break;
                    } else {
                        out.push(c);
                        i += 1;
                    }
                }
                if !closed {
                    return Err(FormulaError::UnterminatedString);
                }
                tokens.push(Token::String(out));
            }
            c if c.is_ascii_digit()
                || (c == '.' && chars.get(i + 1).is_some_and(char::is_ascii_digit)) =>
            {
                let mut raw = String::new();
                let mut saw_dot = false;
                while let Some(&d) = chars.get(i) {
                    if d.is_ascii_digit() {
                        raw.push(d);
                        i += 1;
                    } else if d == '.' && !saw_dot {
                        saw_dot = true;
                        raw.push(d);
                        i += 1;
                    } else {
                        break;
                    }
                }
                let parsed: f64 = raw
                    .parse()
                    .map_err(|_| FormulaError::InvalidNumber(raw.clone()))?;
                if !parsed.is_finite() {
                    return Err(FormulaError::InvalidNumber(raw));
                }
                tokens.push(Token::Number(parsed));
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let mut ident = String::new();
                while let Some(&id_c) = chars.get(i) {
                    if id_c.is_ascii_alphanumeric() || id_c == '_' {
                        ident.push(id_c);
                        i += 1;
                    } else {
                        break;
                    }
                }
                if ident.eq_ignore_ascii_case("true") {
                    tokens.push(Token::Bool(true));
                } else if ident.eq_ignore_ascii_case("false") {
                    tokens.push(Token::Bool(false));
                } else if ident.eq_ignore_ascii_case("null") {
                    tokens.push(Token::Null);
                } else {
                    tokens.push(Token::Ident(ident));
                }
            }
            other => {
                return Err(FormulaError::UnexpectedToken(format!(
                    "unexpected character '{other}'"
                )));
            }
        }
    }

    Ok(tokens)
}

// ============================================================================
// AST & Recursive-Descent Parser
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
enum Expr {
    Literal(Value),
    FieldRef(String),
    Unary {
        op: UnaryOp,
        expr: Box<Expr>,
    },
    Binary {
        op: BinaryOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    Call {
        name: String,
        args: Vec<Expr>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnaryOp {
    Neg,
    Pos,
    Not,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BinaryOp {
    Add,
    Sub,
    Mul,
    Div,
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
}

struct Parser<'a> {
    tokens: &'a [Token],
    pos: usize,
}

impl<'a> Parser<'a> {
    const fn new(tokens: &'a [Token]) -> Self {
        Self { tokens, pos: 0 }
    }

    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next_token(&mut self) -> Option<&Token> {
        let tok = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(tok)
    }

    fn parse_comparison(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_FORMULA_DEPTH {
            return Err(FormulaError::MaxDepthExceeded);
        }
        let mut left = self.parse_additive(depth + 1)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Token::EqEq => BinaryOp::Eq,
                Token::NotEq => BinaryOp::Neq,
                Token::Gt => BinaryOp::Gt,
                Token::Gte => BinaryOp::Gte,
                Token::Lt => BinaryOp::Lt,
                Token::Lte => BinaryOp::Lte,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_additive(depth + 1)?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_additive(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_FORMULA_DEPTH {
            return Err(FormulaError::MaxDepthExceeded);
        }
        let mut left = self.parse_multiplicative(depth + 1)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Token::Plus => BinaryOp::Add,
                Token::Minus => BinaryOp::Sub,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_multiplicative(depth + 1)?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_multiplicative(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_FORMULA_DEPTH {
            return Err(FormulaError::MaxDepthExceeded);
        }
        let mut left = self.parse_unary(depth + 1)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Token::Star => BinaryOp::Mul,
                Token::Slash => BinaryOp::Div,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_unary(depth + 1)?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_FORMULA_DEPTH {
            return Err(FormulaError::MaxDepthExceeded);
        }
        match self.peek() {
            Some(Token::Minus) => {
                self.pos += 1;
                let expr = self.parse_unary(depth + 1)?;
                Ok(Expr::Unary {
                    op: UnaryOp::Neg,
                    expr: Box::new(expr),
                })
            }
            Some(Token::Plus) => {
                self.pos += 1;
                let expr = self.parse_unary(depth + 1)?;
                Ok(Expr::Unary {
                    op: UnaryOp::Pos,
                    expr: Box::new(expr),
                })
            }
            Some(Token::Bang) => {
                self.pos += 1;
                let expr = self.parse_unary(depth + 1)?;
                Ok(Expr::Unary {
                    op: UnaryOp::Not,
                    expr: Box::new(expr),
                })
            }
            _ => self.parse_primary(depth + 1),
        }
    }

    fn parse_primary(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth > MAX_FORMULA_DEPTH {
            return Err(FormulaError::MaxDepthExceeded);
        }
        let Some(tok) = self.next_token().cloned() else {
            return Err(FormulaError::UnexpectedToken(
                "unexpected end of expression".to_string(),
            ));
        };

        match tok {
            Token::Number(n) => Ok(Expr::Literal(f64_to_json_number(n)?)),
            Token::String(s) => Ok(Expr::Literal(Value::String(s))),
            Token::Bool(b) => Ok(Expr::Literal(Value::Bool(b))),
            Token::Null => Ok(Expr::Literal(Value::Null)),
            Token::FieldRef(name) => Ok(Expr::FieldRef(name)),
            Token::Ident(name) => {
                if self.peek() != Some(&Token::LParen) {
                    return Err(FormulaError::UnexpectedToken(format!(
                        "identifier '{name}' must be a function call or wrapped in '{{...}}' field reference"
                    )));
                }
                self.pos += 1; // consume '('
                let mut args = Vec::new();
                if self.peek() != Some(&Token::RParen) {
                    loop {
                        args.push(self.parse_comparison(depth + 1)?);
                        if self.peek() == Some(&Token::Comma) {
                            self.pos += 1;
                        } else {
                            break;
                        }
                    }
                }
                if self.next_token() != Some(&Token::RParen) {
                    return Err(FormulaError::UnexpectedToken(format!(
                        "expected ')' after arguments to '{name}'"
                    )));
                }
                Ok(Expr::Call { name, args })
            }
            Token::LParen => {
                let inner = self.parse_comparison(depth + 1)?;
                if self.next_token() != Some(&Token::RParen) {
                    return Err(FormulaError::UnexpectedToken(
                        "expected closing ')'".to_string(),
                    ));
                }
                Ok(inner)
            }
            other => Err(FormulaError::UnexpectedToken(format!("{other:?}"))),
        }
    }
}

fn parse_formula(expr: &str) -> Result<Expr, FormulaError> {
    let tokens = tokenize(expr)?;
    let mut parser = Parser::new(&tokens);
    let ast = parser.parse_comparison(0)?;
    if parser.peek().is_some() {
        return Err(FormulaError::UnexpectedToken(
            "trailing tokens after expression".to_string(),
        ));
    }
    Ok(ast)
}

fn validate_ast(expr: &Expr, depth: usize) -> Result<(), FormulaError> {
    if depth > MAX_FORMULA_DEPTH {
        return Err(FormulaError::MaxDepthExceeded);
    }
    match expr {
        Expr::Literal(_) | Expr::FieldRef(_) => Ok(()),
        Expr::Unary { expr, .. } => validate_ast(expr, depth + 1),
        Expr::Binary { left, right, .. } => {
            validate_ast(left, depth + 1)?;
            validate_ast(right, depth + 1)
        }
        Expr::Call { name, args } => {
            validate_function_signature(name, args.len())?;
            for arg in args {
                validate_ast(arg, depth + 1)?;
            }
            Ok(())
        }
    }
}

fn validate_function_signature(name: &str, argc: usize) -> Result<(), FormulaError> {
    match name.to_ascii_uppercase().as_str() {
        "IF" => {
            if argc != 3 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "3",
                    got: argc,
                });
            }
        }
        "ROUND" => {
            if !(1..=2).contains(&argc) {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "1 or 2",
                    got: argc,
                });
            }
        }
        "LEN" | "ABS" => {
            if argc != 1 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "1",
                    got: argc,
                });
            }
        }
        "CONCAT" => {}
        "COALESCE" | "SUM" => {
            if argc == 0 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "at least 1",
                    got: argc,
                });
            }
        }
        _ => return Err(FormulaError::UnknownFunction(name.to_string())),
    }
    Ok(())
}

// ============================================================================
// Evaluator
// ============================================================================

fn eval_expr(expr: &Expr, row: &Value, depth: usize) -> Result<Value, FormulaError> {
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
            let lhs = eval_expr(left, row, depth + 1)?;
            let rhs = eval_expr(right, row, depth + 1)?;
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
        _ => Err(FormulaError::UnknownFunction(name.to_string())),
    }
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn formula_evaluates_arithmetic_precedence_and_parentheses() {
        let row = json!({ "price": 12.5, "qty": 4, "discount": 10 });
        assert_eq!(
            evaluate_formula("{price} * {qty} - {discount}", &row),
            Ok(json!(40))
        );
        assert_eq!(
            evaluate_formula("({price} + 2.5) * ({qty} - 1)", &row),
            Ok(json!(45))
        );
        assert_eq!(evaluate_formula("2 + 3 * 4", &row), Ok(json!(14)));
        assert_eq!(evaluate_formula("-(5 + 3)", &row), Ok(json!(-8)));
    }

    #[test]
    fn formula_guards_division_by_zero_and_recursion_depth() {
        let row = json!({ "a": 10, "b": 0 });
        assert_eq!(
            evaluate_formula("{a} / {b}", &row),
            Err(FormulaError::DivisionByZero)
        );
        assert_eq!(
            evaluate_formula("IF({b} == 0, 0, {a} / {b})", &row),
            Ok(json!(0))
        );
        assert_eq!(evaluate_formula_lossy("{a} / {b}", &row), Value::Null);

        // Deeply nested parentheses must fail safely without stack overflow
        let deep = format!("{}{}{}", "(".repeat(40), "1", ")".repeat(40));
        assert_eq!(
            evaluate_formula(&deep, &row),
            Err(FormulaError::MaxDepthExceeded)
        );
    }

    #[test]
    fn formula_evaluates_comparisons_and_all_builtin_functions() {
        let row = json!({
            "score": 88.456,
            "name": "知识库",
            "first": "Hello",
            "second": "World",
            "missing": null,
            "delta": -42.5,
            "nums": [10, 20, 5]
        });

        assert_eq!(
            evaluate_formula("IF({score} >= 85, \"优\", \"良\")", &row),
            Ok(json!("优"))
        );
        assert_eq!(
            evaluate_formula("IF({score} < 60, \"Fail\", \"Pass\")", &row),
            Ok(json!("Pass"))
        );
        assert_eq!(
            evaluate_formula("ROUND({score}, 2)", &row),
            Ok(json!(88.46))
        );
        assert_eq!(evaluate_formula("ROUND({score}, 0)", &row), Ok(json!(88)));
        assert_eq!(evaluate_formula("LEN({name})", &row), Ok(json!(3)));
        assert_eq!(
            evaluate_formula("CONCAT({first}, \" \", {second}, \"!\")", &row),
            Ok(json!("Hello World!"))
        );
        assert_eq!(
            evaluate_formula("COALESCE({missing}, {not_present}, \"fallback\")", &row),
            Ok(json!("fallback"))
        );
        assert_eq!(evaluate_formula("SUM({nums}, 5, 10)", &row), Ok(json!(50)));
        assert_eq!(evaluate_formula("ABS({delta})", &row), Ok(json!(42.5)));
        assert_eq!(evaluate_formula("{score} != 100", &row), Ok(json!(true)));
    }

    #[test]
    fn formula_syntax_validation_catches_errors() {
        assert!(validate_formula_syntax("IF({a} > 0, ROUND({a} / 2, 1), 0)").is_ok());
        assert!(matches!(
            validate_formula_syntax(""),
            Err(FormulaError::EmptyExpression)
        ));
        assert!(matches!(
            validate_formula_syntax("UNKNOWN(1)"),
            Err(FormulaError::UnknownFunction(_))
        ));
        assert!(matches!(
            validate_formula_syntax("IF(1, 2)"),
            Err(FormulaError::InvalidArity { .. })
        ));
        assert!(matches!(
            validate_formula_syntax("{unterminated"),
            Err(FormulaError::UnterminatedFieldRef)
        ));
        assert!(matches!(
            validate_formula_syntax("\"unterminated"),
            Err(FormulaError::UnterminatedString)
        ));
        let too_long = "1+".repeat(1100);
        assert!(matches!(
            validate_formula_syntax(&too_long),
            Err(FormulaError::ExpressionTooLong)
        ));
    }

    #[test]
    fn formula_handles_edge_cases_dates_nulls_and_nested_calls() {
        let row = json!({
            "d1": "2026-05-01",
            "d2": "2026-05-10",
            "tags": ["a", "b", "c"],
            "flag": false,
            "missing": null
        });

        assert_eq!(evaluate_formula("{d2} > {d1}", &row), Ok(json!(true)));
        assert_eq!(evaluate_formula("{d1} <= {d2}", &row), Ok(json!(true)));
        assert_eq!(evaluate_formula("!{flag}", &row), Ok(json!(true)));
        assert_eq!(evaluate_formula("LEN({tags})", &row), Ok(json!(3)));
        assert_eq!(evaluate_formula("LEN({missing})", &row), Ok(json!(0)));
        assert_eq!(evaluate_formula("CONCAT()", &row), Ok(json!("")));
        assert_eq!(
            evaluate_formula("COALESCE({missing}, {absent})", &row),
            Ok(Value::Null)
        );
        assert_eq!(evaluate_formula("ROUND(3.14159)", &row), Ok(json!(3)));
        assert_eq!(
            evaluate_formula("10 / {absent}", &row),
            Err(FormulaError::DivisionByZero)
        );
        assert_eq!(
            evaluate_formula("ABS(SUM(-10, -5, 3))", &row),
            Ok(json!(12))
        );
    }
}
