//! Error-tolerant recursive descent parser for Go 1.23.
//!
//! Follows go/parser closely where the grammar is ambiguous (composite
//! literals in statement headers via expr_lev, [P C] type parameters versus
//! array lengths, grouped parameter names), but never aborts: a missing
//! token is reported and assumed, and unknown tokens are skipped up to the
//! next statement or declaration boundary. Arenas may contain a few orphan
//! expressions created while disambiguating; always walk from File::decls.

use super::ast::*;
use super::lexer::{lex, GroupInfo, Token, T};
use super::pos::Span;
use super::ParseOptions;

/// Maximum syntactic nesting (expressions, types, statements). Deeper input
/// becomes Bad nodes, which keeps recursion within small thread stacks.
const MAX_DEPTH: u32 = 300;
const MAX_ERRORS: usize = 200;

pub(super) fn parse(src: &str, options: ParseOptions) -> File {
    let lexed = lex(src);
    let mut p = Parser {
        src,
        toks: lexed.tokens,
        infos: lexed.infos,
        p: 0,
        prev: None,
        last_end: 0,
        expr_lev: 0,
        depth: 0,
        func_depth: 0,
        options,
        file: File {
            comments: lexed.groups,
            errors: lexed.errors,
            len: src.len() as u32,
            bodies_skipped: options.skip_bodies,
            ..File::default()
        },
    };
    p.file.exprs.reserve(p.toks.len() / 2);
    p.skip_auto();
    p.parse_file();
    let mut file = p.file;
    file.errors.sort_by_key(|e| e.span.start);
    file.errors.dedup_by_key(|e| e.span.start);
    file
}

pub(super) struct Parser<'a> {
    pub src: &'a str,
    pub toks: Vec<Token>,
    pub infos: Vec<GroupInfo>,
    /// Index of the current token (always valid: the stream ends in Eof).
    pub p: usize,
    /// Index of the last consumed non-auto token.
    pub prev: Option<usize>,
    /// End offset of the last consumed non-auto token.
    pub last_end: u32,
    /// < 0 inside control clause headers (no composite literals of bare
    /// type names), > 0 inside parentheses and brackets.
    pub expr_lev: i32,
    pub depth: u32,
    /// > 0 while parsing a function body.
    pub func_depth: u32,
    pub options: ParseOptions,
    pub file: File,
}

impl<'a> Parser<'a> {
    // ---- tokens -------------------------------------------------------

    pub fn tok(&self) -> T {
        self.toks[self.p].kind
    }

    pub fn cur(&self) -> &Token {
        &self.toks[self.p]
    }

    pub fn peek(&self, k: usize) -> T {
        self.toks.get(self.p + k).map_or(T::Eof, |t| t.kind)
    }

    pub fn pos(&self) -> u32 {
        self.toks[self.p].start
    }

    pub fn is_auto_semi(&self) -> bool {
        let t = self.cur();
        t.kind == T::Semi && t.auto
    }

    pub fn next(&mut self) {
        if self.tok() == T::Eof {
            return;
        }
        let t = self.toks[self.p];
        if !t.auto {
            self.prev = Some(self.p);
            self.last_end = t.end;
        }
        self.p += 1;
    }

    /// Auto semicolons never start anything; drop the ones at file start.
    fn skip_auto(&mut self) {
        while self.is_auto_semi() {
            self.p += 1;
        }
    }

    pub fn got(&mut self, kind: T) -> bool {
        if self.tok() == kind {
            self.next();
            true
        } else {
            false
        }
    }

    pub fn text(&self) -> &'a str {
        let t = self.cur();
        &self.src[t.start as usize..t.end as usize]
    }

    // ---- errors -------------------------------------------------------

    pub fn error_at(&mut self, span: Span, message: impl Into<String>) {
        if self.file.errors.len() < MAX_ERRORS {
            self.file.errors.push(SyntaxError {
                span,
                message: message.into(),
            });
        }
    }

    pub fn error_here(&mut self, message: impl Into<String>) {
        let t = self.cur();
        let span = Span::new(t.start, t.end);
        self.error_at(span, message);
    }

    pub fn error_expected(&mut self, what: &str) {
        let found = match self.tok() {
            T::Semi if self.is_auto_semi() => "newline".to_string(),
            T::Eof => "EOF".to_string(),
            _ => self.text().to_string(),
        };
        self.error_here(format!("expected {what}, found {found}"));
    }

    /// Consume kind or report it missing; returns the position either way.
    pub fn expect(&mut self, kind: T, what: &str) -> u32 {
        let pos = self.pos();
        if !self.got(kind) {
            self.error_expected(what);
        }
        pos
    }

    /// Like expect for a closing token, tolerating a newline before it
    /// ("missing ',' before newline").
    pub fn expect_closing(&mut self, kind: T, what: &str) -> u32 {
        if self.is_auto_semi() && self.peek(1) == kind {
            self.error_here("missing ',' before newline");
            self.next();
        }
        self.expect(kind, what)
    }

    pub fn enter(&mut self) -> bool {
        self.depth += 1;
        if self.depth > MAX_DEPTH {
            if self.depth == MAX_DEPTH + 1 {
                self.error_here("nesting too deep");
            }
            return false;
        }
        true
    }

    pub fn leave(&mut self) {
        self.depth -= 1;
    }

    // ---- nodes --------------------------------------------------------

    /// Span from start to the end of the last consumed token.
    pub fn span_from(&self, start: u32) -> Span {
        Span::new(start, self.last_end.max(start))
    }

    pub fn mk(&mut self, start: u32, kind: ExprKind) -> ExprId {
        let span = self.span_from(start);
        self.mk_span(span, kind)
    }

    pub fn mk_span(&mut self, span: Span, kind: ExprKind) -> ExprId {
        let id = ExprId(self.file.exprs.len() as u32);
        self.file.exprs.push(Expr { span, kind });
        id
    }

    /// Zero-width Bad expression right after the last consumed token, so
    /// it stays inside the node that expected it.
    pub fn bad_here(&mut self) -> ExprId {
        let pos = self.last_end;
        self.mk_span(Span::new(pos, pos), ExprKind::Bad)
    }

    pub fn mk_stmt(&mut self, start: u32, kind: StmtKind) -> StmtId {
        let span = self.span_from(start);
        self.mk_stmt_span(span, kind)
    }

    pub fn mk_stmt_span(&mut self, span: Span, kind: StmtKind) -> StmtId {
        let id = StmtId(self.file.stmts.len() as u32);
        self.file.stmts.push(Stmt { span, kind });
        id
    }

    pub fn espan(&self, id: ExprId) -> Span {
        self.file.exprs[id.0 as usize].span
    }

    pub fn ekind(&self, id: ExprId) -> &ExprKind {
        &self.file.exprs[id.0 as usize].kind
    }

    pub fn parse_ident(&mut self) -> Ident {
        let t = *self.cur();
        if t.kind == T::Ident {
            self.next();
            Ident {
                name: self.src[t.start as usize..t.end as usize].to_string(),
                span: Span::new(t.start, t.end),
            }
        } else {
            self.error_expected("identifier");
            Ident {
                name: String::new(),
                span: Span::new(self.last_end, self.last_end),
            }
        }
    }

    pub fn ident_expr(&mut self, ident: Ident) -> ExprId {
        let span = ident.span;
        self.mk_span(span, ExprKind::Ident(ident))
    }

    pub fn parse_ident_list(&mut self) -> Vec<Ident> {
        let mut list = vec![self.parse_ident()];
        while self.tok() == T::Comma && self.peek(1) == T::Ident {
            self.next();
            list.push(self.parse_ident());
        }
        list
    }

    // ---- comments -----------------------------------------------------

    /// Doc comment of the current token: the last comment group before it
    /// that ends on the line right above and is not a trailing comment of
    /// the previous token.
    pub fn lead_comment(&self) -> Option<CommentId> {
        let t = self.cur();
        let before = self.prev.map_or(0, |i| self.toks[i].gidx);
        let g = t.gidx.checked_sub(1)?;
        if g < before {
            return None;
        }
        let info = &self.infos[g as usize];
        (!info.trailing && info.end_line + 1 == t.line).then_some(CommentId(g))
    }

    /// Line comment after the last consumed token (or after an explicit ;
    /// that follows it): a group starting on that line and not followed by
    /// more code on the line where it ends.
    pub fn line_comment(&self) -> Option<CommentId> {
        let mut t = self.prev?;
        if self.tok() == T::Semi && !self.is_auto_semi() {
            t = self.p;
        }
        let mut n = t + 1;
        while n < self.toks.len() && self.toks[n].auto {
            n += 1;
        }
        let next = self.toks.get(n)?;
        let g = self.toks[t].gidx;
        if g >= next.gidx {
            return None;
        }
        let info = &self.infos[g as usize];
        let ends_line = next.line != info.end_line || matches!(next.kind, T::Semi | T::Eof);
        (info.trailing && ends_line).then_some(CommentId(g))
    }

    // ---- recovery -----------------------------------------------------

    /// True at a func/type/var/const/import keyword in column 0, which in
    /// formatted code always starts a top-level declaration. Used to close
    /// unbalanced function bodies of a buffer being edited.
    pub fn at_decl_boundary(&self) -> bool {
        let t = self.cur();
        let col0 = t.start == 0 || self.src.as_bytes().get(t.start as usize - 1) == Some(&b'\n');
        col0 && match t.kind {
            T::Func => matches!(self.peek(1), T::Ident | T::LParen),
            T::Type | T::Var | T::Const | T::Import => self.func_depth > 0,
            _ => false,
        }
    }

    /// Skip a broken statement: up to and including the next ; at this
    /// nesting level, or up to an unmatched }, case or default.
    pub fn skip_stmt(&mut self) {
        let mut nest = 0i32;
        loop {
            match self.tok() {
                T::Eof => return,
                T::Semi if nest == 0 => {
                    self.next();
                    return;
                }
                T::LBrace | T::LParen | T::LBrack => nest += 1,
                T::RParen | T::RBrack if nest > 0 => nest -= 1,
                T::RBrace if nest > 0 => nest -= 1,
                T::RBrace => return,
                T::Case | T::Default if nest == 0 => return,
                _ if self.at_decl_boundary() => return,
                _ => {}
            }
            self.next();
        }
    }

    /// Skip a balanced { ... } block starting at the current {.
    pub fn skip_braces(&mut self) -> Span {
        let start = self.pos();
        let mut nest = 0i32;
        loop {
            match self.tok() {
                T::Eof => break,
                T::LBrace => nest += 1,
                T::RBrace => {
                    nest -= 1;
                    if nest == 0 {
                        self.next();
                        break;
                    }
                }
                _ if nest > 0 && self.at_decl_boundary() => {
                    self.error_here("missing }");
                    break;
                }
                _ => {}
            }
            self.next();
        }
        self.span_from(start)
    }
}

/// Binary operator of a token.
pub(super) fn binary_op(kind: T) -> Option<BinaryOp> {
    use BinaryOp::*;
    Some(match kind {
        T::Add => Add,
        T::Sub => Sub,
        T::Mul => Mul,
        T::Quo => Quo,
        T::Rem => Rem,
        T::And => And,
        T::Or => Or,
        T::Xor => Xor,
        T::Shl => Shl,
        T::Shr => Shr,
        T::AndNot => AndNot,
        T::LAnd => LAnd,
        T::LOr => LOr,
        T::Eql => Eql,
        T::Neq => Neq,
        T::Lss => Lss,
        T::Leq => Leq,
        T::Gtr => Gtr,
        T::Geq => Geq,
        _ => return None,
    })
}

pub(super) fn assign_op(kind: T) -> Option<AssignOp> {
    use BinaryOp::*;
    Some(match kind {
        T::Assign => AssignOp::Assign,
        T::Define => AssignOp::Define,
        T::AddAssign => AssignOp::Op(Add),
        T::SubAssign => AssignOp::Op(Sub),
        T::MulAssign => AssignOp::Op(Mul),
        T::QuoAssign => AssignOp::Op(Quo),
        T::RemAssign => AssignOp::Op(Rem),
        T::AndAssign => AssignOp::Op(And),
        T::OrAssign => AssignOp::Op(Or),
        T::XorAssign => AssignOp::Op(Xor),
        T::ShlAssign => AssignOp::Op(Shl),
        T::ShrAssign => AssignOp::Op(Shr),
        T::AndNotAssign => AssignOp::Op(AndNot),
        _ => return None,
    })
}

/// Tokens that can start a type.
pub(super) fn starts_type(kind: T) -> bool {
    matches!(
        kind,
        T::Ident
            | T::LParen
            | T::LBrack
            | T::Mul
            | T::Func
            | T::Map
            | T::Chan
            | T::Struct
            | T::Interface
            | T::Arrow
    )
}

mod decl;
mod expr;
mod stmt;
mod types;
