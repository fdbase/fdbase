//! Deterministic, zero-script `when` clause tokenizer, recursive-descent AST, and evaluator.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use WhenErrorCode as C;

pub const MAX_WHEN_EXPR_LENGTH: usize = 1024;
pub const MAX_WHEN_TOKENS: usize = 128;
pub const MAX_WHEN_DEPTH: usize = 16;
pub const MAX_WHEN_ARRAY_ITEMS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WhenValue {
    Bool(bool),
    String(String),
    Null,
}
impl WhenValue {
    #[must_use]
    pub fn is_truthy(&self) -> bool {
        matches!(self, Self::Bool(true)) || matches!(self, Self::String(s) if !s.is_empty())
    }
}
pub type WhenContext = HashMap<String, WhenValue>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WhenErrorCode {
    EmptyExpression,
    ExprLengthExceeded,
    TokenLimitExceeded,
    DepthLimitExceeded,
    ArrayLimitExceeded,
    UnterminatedString,
    InvalidToken,
    SyntaxError,
}
impl WhenErrorCode {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::EmptyExpression => "empty_expression",
            Self::ExprLengthExceeded => "expr_length_exceeded",
            Self::TokenLimitExceeded => "token_limit_exceeded",
            Self::DepthLimitExceeded => "depth_limit_exceeded",
            Self::ArrayLimitExceeded => "array_limit_exceeded",
            Self::UnterminatedString => "unterminated_string",
            Self::InvalidToken => "invalid_token",
            Self::SyntaxError => "syntax_error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{}: {message}", code.as_str())]
pub struct WhenError {
    pub code: WhenErrorCode,
    pub message: String,
}

fn err(code: C, msg: &str) -> WhenError {
    WhenError {
        code,
        message: msg.into(),
    }
}
macro_rules! ensure {
    ($c:expr, $k:expr, $m:expr) => {
        if !($c) {
            return Err(err($k, $m));
        }
    };
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Op(&'static str),
    Lit(WhenValue),
    Id(String),
}
#[derive(Debug, Clone, PartialEq, Eq)]
enum Expr {
    Bin(&'static str, Box<Expr>, Box<Expr>),
    Not(Box<Expr>),
    In(Box<Expr>, Vec<WhenValue>),
    Lit(WhenValue),
    Key(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WhenExpr {
    root: Expr,
}
impl WhenExpr {
    pub fn parse(input: &str) -> Result<Self, WhenError> {
        ensure!(
            input.chars().count() <= MAX_WHEN_EXPR_LENGTH,
            C::ExprLengthExceeded,
            "len"
        );
        let toks = tokenize(input)?;
        ensure!(!toks.is_empty(), C::EmptyExpression, "empty");
        let mut p = Parser {
            toks: &toks,
            pos: 0,
            depth: 0,
        };
        let root = p.expr(0)?;
        ensure!(p.pos == p.toks.len(), C::SyntaxError, "trailing");
        Ok(Self { root })
    }
    #[must_use]
    pub fn evaluate(&self, ctx: &WhenContext) -> bool {
        eval(&self.root, ctx).is_truthy()
    }
}

pub struct WhenEvaluator;
impl WhenEvaluator {
    pub fn parse(expr: &str) -> Result<WhenExpr, WhenError> {
        WhenExpr::parse(expr)
    }
    pub fn evaluate(expr: &str, ctx: &WhenContext) -> Result<bool, WhenError> {
        Ok(WhenExpr::parse(expr)?.evaluate(ctx))
    }
    pub fn evaluate_optional(expr: Option<&str>, ctx: &WhenContext) -> Result<bool, WhenError> {
        expr.map_or(Ok(true), |s| Self::evaluate(s, ctx))
    }
}

fn tokenize(input: &str) -> Result<Vec<Tok>, WhenError> {
    let ops = ["&&", "||", "==", "!=", "!", "(", ")", "[", "]", ","];
    let (mut tokens, mut rest) = (Vec::new(), input);
    while let Some(ch) = rest.chars().next() {
        if ch.is_whitespace() {
            rest = &rest[ch.len_utf8()..];
            continue;
        }
        let tok = if let Some(op) = ops.into_iter().find(|o| rest.starts_with(o)) {
            rest = &rest[op.len()..];
            Tok::Op(op)
        } else if ch == '\'' || ch == '"' {
            let (mut s, mut it) = (String::new(), rest[1..].chars());
            loop {
                let c = it.next().ok_or_else(|| err(C::UnterminatedString, "eof"))?;
                if c == '\\' {
                    let n = it.next().ok_or_else(|| err(C::UnterminatedString, "esc"))?;
                    ensure!(matches!(n, '\\' | '\'' | '"'), C::InvalidToken, "esc");
                    s.push(n);
                } else if c == ch {
                    rest = it.as_str();
                    break;
                } else {
                    ensure!(c != '\0', C::InvalidToken, "nul");
                    s.push(c);
                }
            }
            Tok::Lit(WhenValue::String(s))
        } else if ch.is_ascii_alphabetic() || ch == '_' {
            let end = rest
                .find(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.'))
                .unwrap_or(rest.len());
            let (w, tail) = rest.split_at(end);
            rest = tail;
            ensure!(
                !w.ends_with('.') && !w.contains(".."),
                C::InvalidToken,
                "key"
            );
            match w {
                "true" => Tok::Lit(WhenValue::Bool(true)),
                "false" => Tok::Lit(WhenValue::Bool(false)),
                "in" => Tok::Op("in"),
                _ => Tok::Id(w.into()),
            }
        } else {
            return Err(err(C::InvalidToken, "char"));
        };
        tokens.push(tok);
        ensure!(
            tokens.len() <= MAX_WHEN_TOKENS,
            C::TokenLimitExceeded,
            "tokens"
        );
    }
    Ok(tokens)
}

struct Parser<'a> {
    toks: &'a [Tok],
    pos: usize,
    depth: usize,
}
impl Parser<'_> {
    fn eat(&mut self, op: &'static str) -> bool {
        let h = self.toks.get(self.pos) == Some(&Tok::Op(op));
        self.pos += usize::from(h);
        h
    }
    fn bump(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        self.pos += usize::from(t.is_some());
        t
    }
    fn expr(&mut self, prec: u8) -> Result<Expr, WhenError> {
        if prec <= 1 {
            let op = if prec == 0 { "||" } else { "&&" };
            let mut l = self.expr(prec + 1)?;
            while self.eat(op) {
                l = Expr::Bin(op, Box::new(l), Box::new(self.expr(prec + 1)?));
            }
            return Ok(l);
        }
        if prec == 2 && self.eat("!") {
            self.depth += 1;
            ensure!(self.depth <= MAX_WHEN_DEPTH, C::DepthLimitExceeded, "depth");
            let e = self.expr(2)?;
            self.depth -= 1;
            return Ok(Expr::Not(Box::new(e)));
        }
        let l = self.prim()?;
        if prec == 2 && self.eat("==") {
            Ok(Expr::Bin("==", Box::new(l), Box::new(self.prim()?)))
        } else if prec == 2 && self.eat("!=") {
            Ok(Expr::Bin("!=", Box::new(l), Box::new(self.prim()?)))
        } else if prec == 2 && self.eat("in") {
            Ok(Expr::In(Box::new(l), self.arr()?))
        } else {
            Ok(l)
        }
    }
    fn prim(&mut self) -> Result<Expr, WhenError> {
        match self.bump() {
            Some(Tok::Op("(")) => {
                self.depth += 1;
                ensure!(self.depth <= MAX_WHEN_DEPTH, C::DepthLimitExceeded, "depth");
                let e = self.expr(0)?;
                self.depth -= 1;
                ensure!(self.eat(")"), C::SyntaxError, ")");
                Ok(e)
            }
            Some(Tok::Lit(v)) => Ok(Expr::Lit(v)),
            Some(Tok::Id(k)) => Ok(Expr::Key(k)),
            _ => Err(err(C::SyntaxError, "atom")),
        }
    }
    fn arr(&mut self) -> Result<Vec<WhenValue>, WhenError> {
        ensure!(self.eat("["), C::SyntaxError, "[");
        let mut items = Vec::new();
        if self.eat("]") {
            return Ok(items);
        }
        loop {
            let Some(Tok::Lit(v)) = self.bump() else {
                return Err(err(C::SyntaxError, "lit"));
            };
            items.push(v);
            ensure!(
                items.len() <= MAX_WHEN_ARRAY_ITEMS,
                C::ArrayLimitExceeded,
                "arr"
            );
            if self.eat(",") {
                continue;
            }
            ensure!(self.eat("]"), C::SyntaxError, "]");
            return Ok(items);
        }
    }
}

fn eval(e: &Expr, ctx: &WhenContext) -> WhenValue {
    match e {
        Expr::Bin("||", l, r) => {
            WhenValue::Bool(eval(l, ctx).is_truthy() || eval(r, ctx).is_truthy())
        }
        Expr::Bin("&&", l, r) => {
            WhenValue::Bool(eval(l, ctx).is_truthy() && eval(r, ctx).is_truthy())
        }
        Expr::Bin("==", l, r) => WhenValue::Bool(eval(l, ctx) == eval(r, ctx)),
        Expr::Bin("!=", l, r) => WhenValue::Bool(eval(l, ctx) != eval(r, ctx)),
        Expr::Not(x) => WhenValue::Bool(!eval(x, ctx).is_truthy()),
        Expr::In(l, items) => WhenValue::Bool(items.contains(&eval(l, ctx))),
        Expr::Lit(v) => v.clone(),
        Expr::Key(k) => ctx.get(k).cloned().unwrap_or(WhenValue::Null),
        Expr::Bin(_, _, _) => WhenValue::Bool(false),
    }
}
