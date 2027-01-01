//! Pure Rust safe formula parser and evaluator for Structured Tables (`W20`).
//!
//! Supports `{Field}` references, arithmetic (`+ - * /`), parentheses, comparisons
//! (`== != > >= < <=`), boolean/null/string/number literals (including scientific notation),
//! and built-in functions (`IF`, `AND`, `OR`, `NOT`, `ROUND`, `LEN`, `LOWER`, `UPPER`, `TRIM`,
//! `CONTAINS`, `CONCAT`, `COALESCE`, `SUM`, `MIN`, `MAX`, `AVG`, `ABS`, `TODAY`,
//! `DAYS_BETWEEN`).
//!
//! Strictly guards against division by zero, non-finite IEEE-754 values, expression length,
//! token count, and recursion depth. Contains zero `.unwrap()` / `.expect()` calls.

use std::collections::HashSet;
use std::fmt;

use fdbase_proto::AppError;
use serde_json::Value;

mod eval;

use eval::eval_expr;
pub(crate) use eval::f64_to_json_number;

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
    InvalidArgument(String),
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
            Self::InvalidArgument(msg) => write!(f, "invalid formula argument: {msg}"),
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

/// Pre-compiled and validated formula AST suitable for reuse across all rows in a query.
#[derive(Debug, Clone, PartialEq)]
pub struct CompiledFormula {
    ast: Expr,
    referenced_fields: Vec<String>,
}

impl CompiledFormula {
    /// Parses, validates, and compiles a formula expression into a reusable AST.
    pub fn compile(expr: &str) -> Result<Self, FormulaError> {
        let ast = parse_formula(expr)?;
        validate_ast(&ast, 0)?;
        let mut refs = Vec::new();
        let mut seen = HashSet::new();
        collect_field_refs(&ast, &mut refs, &mut seen);
        Ok(Self {
            ast,
            referenced_fields: refs,
        })
    }

    /// Evaluates the compiled formula against a row JSON object (`Value::Object`).
    pub fn evaluate(&self, row_values: &Value) -> Result<Value, FormulaError> {
        eval_expr(&self.ast, row_values, 0)
    }

    /// Evaluates the compiled formula for cell display, returning a structured `#ERR: ...`
    /// string instead of silently swallowing runtime errors to `null`.
    #[must_use]
    pub fn evaluate_for_cell(&self, row_values: &Value) -> Value {
        match self.evaluate(row_values) {
            Ok(val) => val,
            Err(err) => Value::String(format!("#ERR: {err}")),
        }
    }

    /// Returns the deduplicated list of `{Field}` references used by this formula.
    #[must_use]
    pub fn referenced_fields(&self) -> &[String] {
        &self.referenced_fields
    }
}

/// Parses and compiles a formula expression into a reusable [`CompiledFormula`].
pub fn compile_formula(expr: &str) -> Result<CompiledFormula, FormulaError> {
    CompiledFormula::compile(expr)
}

/// Extracts all unique `{Field}` references declared in a formula expression.
pub fn extract_formula_field_refs(expr: &str) -> Result<Vec<String>, FormulaError> {
    Ok(CompiledFormula::compile(expr)?.referenced_fields)
}

/// Validates formula syntax, function names, arity, and nesting depth without evaluating.
pub fn validate_formula_syntax(expr: &str) -> Result<(), FormulaError> {
    let _ = CompiledFormula::compile(expr)?;
    Ok(())
}

/// Safely evaluates a formula expression against a row JSON object (`Value::Object`).
///
/// Missing `{Field}` references evaluate to `Value::Null`. Division by zero, invalid syntax,
/// and excessive nesting return typed [`FormulaError`] variants without panicking.
pub fn evaluate_formula(expr: &str, row_values: &Value) -> Result<Value, FormulaError> {
    let compiled = CompiledFormula::compile(expr)?;
    compiled.evaluate(row_values)
}

/// Evaluates a formula and returns a structured `#ERR: ...` string on syntax/runtime errors.
#[must_use]
pub fn evaluate_formula_display(expr: &str, row_values: &Value) -> Value {
    match CompiledFormula::compile(expr) {
        Ok(compiled) => compiled.evaluate_for_cell(row_values),
        Err(err) => Value::String(format!("#ERR: {err}")),
    }
}

/// Evaluates a formula and gracefully falls back to `Value::Null` on runtime errors
/// (kept for backward compatibility; table enrichment uses [`CompiledFormula::evaluate_for_cell`]).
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
                // Optional scientific notation exponent: e.g. `1e5`, `2.5E-3`, `1e+2`
                if let Some(&exp_ch) = chars.get(i)
                    && matches!(exp_ch, 'e' | 'E')
                {
                    let next_after_e = chars.get(i + 1).copied();
                    let next_after_sign = chars.get(i + 2).copied();
                    let has_exp_digits = next_after_e.is_some_and(|ch| ch.is_ascii_digit())
                        || (matches!(next_after_e, Some('+' | '-'))
                            && next_after_sign.is_some_and(|ch| ch.is_ascii_digit()));
                    if has_exp_digits {
                        raw.push(exp_ch);
                        i += 1;
                        if let Some(&sign) = chars.get(i)
                            && matches!(sign, '+' | '-')
                        {
                            raw.push(sign);
                            i += 1;
                        }
                        while let Some(&d) = chars.get(i) {
                            if d.is_ascii_digit() {
                                raw.push(d);
                                i += 1;
                            } else {
                                break;
                            }
                        }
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
pub(super) enum Expr {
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
pub(super) enum UnaryOp {
    Neg,
    Pos,
    Not,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BinaryOp {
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
        let mut left = self.parse_additive(depth)?;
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
            let right = self.parse_additive(depth)?;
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
        let mut left = self.parse_multiplicative(depth)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Token::Plus => BinaryOp::Add,
                Token::Minus => BinaryOp::Sub,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_multiplicative(depth)?;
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
        let mut left = self.parse_unary(depth)?;
        while let Some(tok) = self.peek() {
            let op = match tok {
                Token::Star => BinaryOp::Mul,
                Token::Slash => BinaryOp::Div,
                _ => break,
            };
            self.pos += 1;
            let right = self.parse_unary(depth)?;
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
            _ => self.parse_primary(depth),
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

fn collect_field_refs(expr: &Expr, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    match expr {
        Expr::Literal(_) => {}
        Expr::FieldRef(name) => {
            if seen.insert(name.clone()) {
                out.push(name.clone());
            }
        }
        Expr::Unary { expr, .. } => collect_field_refs(expr, out, seen),
        Expr::Binary { left, right, .. } => {
            collect_field_refs(left, out, seen);
            collect_field_refs(right, out, seen);
        }
        Expr::Call { args, .. } => {
            for arg in args {
                collect_field_refs(arg, out, seen);
            }
        }
    }
}

fn validate_ast(expr: &Expr, depth: usize) -> Result<(), FormulaError> {
    if depth > MAX_FORMULA_DEPTH {
        return Err(FormulaError::MaxDepthExceeded);
    }
    match expr {
        Expr::Literal(_) | Expr::FieldRef(_) => Ok(()),
        Expr::Unary { expr, .. } => validate_ast(expr, depth + 1),
        Expr::Binary { left, right, .. } => {
            validate_ast(left, depth)?;
            validate_ast(right, depth)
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

pub(super) fn validate_function_signature(name: &str, argc: usize) -> Result<(), FormulaError> {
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
        "LEN" | "ABS" | "NOT" | "LOWER" | "UPPER" | "TRIM" => {
            if argc != 1 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "1",
                    got: argc,
                });
            }
        }
        "CONTAINS" | "DAYS_BETWEEN" => {
            if argc != 2 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "2",
                    got: argc,
                });
            }
        }
        "TODAY" => {
            if argc != 0 {
                return Err(FormulaError::InvalidArity {
                    func: name.to_string(),
                    expected: "0",
                    got: argc,
                });
            }
        }
        "CONCAT" => {}
        "COALESCE" | "SUM" | "AND" | "OR" | "MIN" | "MAX" | "AVG" => {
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

    #[test]
    fn formula_supports_logic_string_aggregate_date_functions_and_deep_nesting() {
        let row = json!({
            "a": true,
            "b": false,
            "name": "  Hello World  ",
            "tags": ["P0", "Backend"],
            "nums": [10, 20, 30],
            "start_date": "2026-05-01",
            "end_date": "2026-05-15",
            "schedule": { "start": "2026-05-01", "end": "2026-05-10" },
            "sci": 1.5e2
        });

        assert_eq!(
            evaluate_formula("AND({a}, 1, \"ok\")", &row),
            Ok(json!(true))
        );
        assert_eq!(evaluate_formula("AND({a}, {b})", &row), Ok(json!(false)));
        assert_eq!(evaluate_formula("OR({b}, {a})", &row), Ok(json!(true)));
        assert_eq!(evaluate_formula("OR({b}, 0, null)", &row), Ok(json!(false)));
        assert_eq!(evaluate_formula("NOT({b})", &row), Ok(json!(true)));
        // Short-circuit prevents division by zero on untaken branch
        assert_eq!(
            evaluate_formula("AND(false, 1 / 0)", &row),
            Ok(json!(false))
        );
        assert_eq!(evaluate_formula("OR(true, 1 / 0)", &row), Ok(json!(true)));

        assert_eq!(
            evaluate_formula("LOWER(TRIM({name}))", &row),
            Ok(json!("hello world"))
        );
        assert_eq!(
            evaluate_formula("UPPER(TRIM({name}))", &row),
            Ok(json!("HELLO WORLD"))
        );
        assert_eq!(
            evaluate_formula("CONTAINS({name}, \"World\")", &row),
            Ok(json!(true))
        );
        assert_eq!(
            evaluate_formula("CONTAINS({tags}, \"P0\")", &row),
            Ok(json!(true))
        );
        assert_eq!(
            evaluate_formula("CONTAINS({tags}, \"Missing\")", &row),
            Ok(json!(false))
        );

        assert_eq!(evaluate_formula("MIN({nums}, 5)", &row), Ok(json!(5)));
        assert_eq!(evaluate_formula("MAX({nums}, 45)", &row), Ok(json!(45)));
        assert_eq!(evaluate_formula("AVG({nums})", &row), Ok(json!(20)));
        assert_eq!(evaluate_formula("MIN(null)", &row), Ok(Value::Null));

        assert_eq!(
            evaluate_formula("DAYS_BETWEEN({start_date}, {end_date})", &row),
            Ok(json!(14))
        );
        assert_eq!(
            evaluate_formula("DAYS_BETWEEN({schedule}, \"2026-05-06\")", &row),
            Ok(json!(5))
        );
        assert!(matches!(
            evaluate_formula("DAYS_BETWEEN(\"2026-02-30\", \"2026-03-01\")", &row),
            Err(FormulaError::InvalidArgument(_))
        ));

        let today = evaluate_formula("TODAY()", &row);
        assert!(today.is_ok());
        if let Ok(Value::String(s)) = today {
            assert_eq!(s.len(), 10);
            assert_eq!(&s[4..5], "-");
            assert_eq!(&s[7..8], "-");
        }

        // Scientific notation literal support
        assert_eq!(evaluate_formula("1e3 + 2.5e-1", &row), Ok(json!(1000.25)));

        // Depth tracking allows > 5 levels of real nesting (e.g. 12 nested IFs)
        let mut nested_if = "99".to_string();
        for i in (0..12).rev() {
            nested_if = format!("IF(false, {i}, {nested_if})");
        }
        assert_eq!(evaluate_formula(&nested_if, &row), Ok(json!(99)));

        // Compiled AST reuse & structured #ERR display string
        let compiled = compile_formula("10 / 0");
        assert!(compiled.is_ok());
        if let Ok(cf) = compiled {
            let err_val = cf.evaluate_for_cell(&row);
            assert!(
                err_val
                    .as_str()
                    .is_some_and(|s| s.starts_with("#ERR:") && s.contains("division by zero"))
            );
        }
    }
}
