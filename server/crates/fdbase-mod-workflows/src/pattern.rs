//! Linear-time ReDoS-proof lightweight regex matcher (zero external dependencies).
//!
//! Supports `^`, `$`, `.`, `*`, `+`, `?`, `|`, `(...)`, `[a-z0-9]`, `[^...]`, `\d`, `\w`, `\s`,
//! and backslash escapes via Thompson NFA simulation in guaranteed `O(|pattern| * |text|)` time.

use fdbase_proto::AppError;

/// Maximum allowed regex pattern length (prevents pathological patterns).
const MAX_REGEX_PATTERN_LEN: usize = 256;

#[derive(Debug, Clone)]
enum CharMatcher {
    Any,
    Literal(char),
    Digit,
    Word,
    Space,
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

impl CharMatcher {
    fn matches(&self, c: char) -> bool {
        match self {
            Self::Any => c != '\n',
            Self::Literal(expected) => c == *expected,
            Self::Digit => c.is_ascii_digit(),
            Self::Word => c.is_ascii_alphanumeric() || c == '_',
            Self::Space => c.is_whitespace(),
            Self::Class { negated, ranges } => {
                let hit = ranges.iter().any(|&(lo, hi)| c >= lo && c <= hi);
                if *negated { !hit } else { hit }
            }
        }
    }
}

#[derive(Debug, Clone)]
enum NfaState {
    Match,
    Split(usize, usize),
    Step(CharMatcher, usize),
    AnchorStart(usize),
    AnchorEnd(usize),
}

struct NfaFrag {
    start: usize,
    outs: Vec<usize>,
}

struct NfaBuilder {
    states: Vec<NfaState>,
}

impl NfaBuilder {
    fn new() -> Self {
        Self { states: Vec::new() }
    }

    fn push(&mut self, state: NfaState) -> usize {
        let idx = self.states.len();
        self.states.push(state);
        idx
    }

    fn patch(&mut self, outs: &[usize], target: usize) {
        for &idx in outs {
            if let Some(st) = self.states.get_mut(idx) {
                match st {
                    NfaState::Step(_, next)
                    | NfaState::AnchorStart(next)
                    | NfaState::AnchorEnd(next) => *next = target,
                    NfaState::Split(a, b) => {
                        if *a == usize::MAX {
                            *a = target;
                        }
                        if *b == usize::MAX {
                            *b = target;
                        }
                    }
                    NfaState::Match => {}
                }
            }
        }
    }
}

struct RegexParser<'a> {
    chars: &'a [char],
    pos: usize,
    builder: NfaBuilder,
}

impl<'a> RegexParser<'a> {
    fn parse(pattern: &str) -> Result<(Vec<NfaState>, usize), AppError> {
        let chars: Vec<char> = pattern.chars().collect();
        let mut parser = RegexParser {
            chars: &chars,
            pos: 0,
            builder: NfaBuilder::new(),
        };
        let frag = parser.parse_alt()?;
        if parser.pos != parser.chars.len() {
            return Err(AppError::BadRequest(format!(
                "unexpected character in regex pattern at position {}",
                parser.pos
            )));
        }
        let match_state = parser.builder.push(NfaState::Match);
        parser.builder.patch(&frag.outs, match_state);
        Ok((parser.builder.states, frag.start))
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn parse_alt(&mut self) -> Result<NfaFrag, AppError> {
        let mut left = self.parse_concat()?;
        while self.peek() == Some('|') {
            self.pos += 1;
            let right = self.parse_concat()?;
            let split = self.builder.push(NfaState::Split(left.start, right.start));
            let mut outs = left.outs;
            outs.extend(right.outs);
            left = NfaFrag { start: split, outs };
        }
        Ok(left)
    }

    fn parse_concat(&mut self) -> Result<NfaFrag, AppError> {
        let mut parts: Vec<NfaFrag> = Vec::new();
        while let Some(c) = self.peek() {
            if c == ')' || c == '|' {
                break;
            }
            parts.push(self.parse_quantified()?);
        }
        if parts.is_empty() {
            let nop = self.builder.push(NfaState::Split(usize::MAX, usize::MAX));
            return Ok(NfaFrag {
                start: nop,
                outs: vec![nop],
            });
        }
        let mut iter = parts.into_iter();
        let Some(mut acc) = iter.next() else {
            return Err(AppError::Internal("empty regex concat".into()));
        };
        for next in iter {
            self.builder.patch(&acc.outs, next.start);
            acc.outs = next.outs;
        }
        Ok(acc)
    }

    fn parse_quantified(&mut self) -> Result<NfaFrag, AppError> {
        let atom = self.parse_atom()?;
        match self.peek() {
            Some('*') => {
                self.pos += 1;
                let split = self.builder.push(NfaState::Split(atom.start, usize::MAX));
                self.builder.patch(&atom.outs, split);
                Ok(NfaFrag {
                    start: split,
                    outs: vec![split],
                })
            }
            Some('+') => {
                self.pos += 1;
                let split = self.builder.push(NfaState::Split(atom.start, usize::MAX));
                self.builder.patch(&atom.outs, split);
                Ok(NfaFrag {
                    start: atom.start,
                    outs: vec![split],
                })
            }
            Some('?') => {
                self.pos += 1;
                let split = self.builder.push(NfaState::Split(atom.start, usize::MAX));
                let mut outs = atom.outs;
                outs.push(split);
                Ok(NfaFrag { start: split, outs })
            }
            _ => Ok(atom),
        }
    }

    fn parse_atom(&mut self) -> Result<NfaFrag, AppError> {
        let Some(c) = self.peek() else {
            return Err(AppError::BadRequest(
                "unexpected end of regex pattern".into(),
            ));
        };
        match c {
            '(' => {
                self.pos += 1;
                let inner = self.parse_alt()?;
                if self.peek() != Some(')') {
                    return Err(AppError::BadRequest("unclosed '(' in regex pattern".into()));
                }
                self.pos += 1;
                Ok(inner)
            }
            '^' => {
                self.pos += 1;
                let s = self.builder.push(NfaState::AnchorStart(usize::MAX));
                Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                })
            }
            '$' => {
                self.pos += 1;
                let s = self.builder.push(NfaState::AnchorEnd(usize::MAX));
                Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                })
            }
            '.' => {
                self.pos += 1;
                let s = self
                    .builder
                    .push(NfaState::Step(CharMatcher::Any, usize::MAX));
                Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                })
            }
            '[' => self.parse_char_class(),
            '\\' => {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    return Err(AppError::BadRequest(
                        "trailing '\\' in regex pattern".into(),
                    ));
                };
                self.pos += 1;
                let matcher = match esc {
                    'd' => CharMatcher::Digit,
                    'w' => CharMatcher::Word,
                    's' => CharMatcher::Space,
                    other => CharMatcher::Literal(other),
                };
                let s = self.builder.push(NfaState::Step(matcher, usize::MAX));
                Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                })
            }
            '*' | '+' | '?' => Err(AppError::BadRequest(format!(
                "quantifier '{c}' missing preceding atom in regex pattern"
            ))),
            lit => {
                self.pos += 1;
                let s = self
                    .builder
                    .push(NfaState::Step(CharMatcher::Literal(lit), usize::MAX));
                Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                })
            }
        }
    }

    fn parse_char_class(&mut self) -> Result<NfaFrag, AppError> {
        self.pos += 1;
        let negated = if self.peek() == Some('^') {
            self.pos += 1;
            true
        } else {
            false
        };
        let mut ranges = Vec::new();
        while let Some(c) = self.peek() {
            if c == ']' && !ranges.is_empty() {
                self.pos += 1;
                let s = self.builder.push(NfaState::Step(
                    CharMatcher::Class { negated, ranges },
                    usize::MAX,
                ));
                return Ok(NfaFrag {
                    start: s,
                    outs: vec![s],
                });
            }
            let first = if c == '\\' {
                self.pos += 1;
                let Some(esc) = self.peek() else {
                    return Err(AppError::BadRequest(
                        "unclosed character class in regex pattern".into(),
                    ));
                };
                self.pos += 1;
                esc
            } else {
                self.pos += 1;
                c
            };
            if self.peek() == Some('-') && self.chars.get(self.pos + 1).is_some_and(|&n| n != ']') {
                self.pos += 1;
                let Some(end) = self.peek() else {
                    return Err(AppError::BadRequest(
                        "unclosed character range in regex pattern".into(),
                    ));
                };
                self.pos += 1;
                if first > end {
                    return Err(AppError::BadRequest(format!(
                        "invalid character range '{first}-{end}' in regex pattern"
                    )));
                }
                ranges.push((first, end));
            } else {
                ranges.push((first, first));
            }
        }
        Err(AppError::BadRequest(
            "unclosed '[' character class in regex pattern".into(),
        ))
    }
}

/// Evaluates whether `text` contains a match for `pattern` in guaranteed `O(|pattern| * |text|)`
/// time via Thompson NFA simulation (zero catastrophic backtracking).
pub fn match_safe_regex(pattern: &str, text: &str) -> Result<bool, AppError> {
    if pattern.chars().count() > MAX_REGEX_PATTERN_LEN {
        return Err(AppError::BadRequest(format!(
            "regex pattern exceeds max length {MAX_REGEX_PATTERN_LEN}"
        )));
    }
    let (states, start) = RegexParser::parse(pattern)?;
    let chars: Vec<char> = text.chars().collect();
    let len = chars.len();

    let mut current = vec![false; states.len()];
    let mut next = vec![false; states.len()];

    for pos in 0..=len {
        add_nfa_state(&states, start, pos == 0, pos == len, &mut current);
        if current
            .iter()
            .enumerate()
            .any(|(idx, &active)| active && matches!(states.get(idx), Some(NfaState::Match)))
        {
            return Ok(true);
        }
        let Some(&ch) = chars.get(pos) else {
            break;
        };
        next.fill(false);
        for (idx, &active) in current.iter().enumerate() {
            if !active {
                continue;
            }
            if let Some(NfaState::Step(matcher, target)) = states.get(idx)
                && matcher.matches(ch)
            {
                add_nfa_state(&states, *target, false, pos + 1 == len, &mut next);
            }
        }
        std::mem::swap(&mut current, &mut next);
    }

    Ok(false)
}

fn add_nfa_state(
    states: &[NfaState],
    idx: usize,
    at_start: bool,
    at_end: bool,
    visited: &mut [bool],
) {
    let mut stack = vec![idx];
    while let Some(s) = stack.pop() {
        if s >= states.len() || visited[s] {
            continue;
        }
        visited[s] = true;
        match states[s] {
            NfaState::Split(a, b) => {
                if a < states.len() {
                    stack.push(a);
                }
                if b < states.len() {
                    stack.push(b);
                }
            }
            NfaState::AnchorStart(target) => {
                if at_start && target < states.len() {
                    stack.push(target);
                }
            }
            NfaState::AnchorEnd(target) => {
                if at_end && target < states.len() {
                    stack.push(target);
                }
            }
            NfaState::Step(_, _) | NfaState::Match => {}
        }
    }
}
