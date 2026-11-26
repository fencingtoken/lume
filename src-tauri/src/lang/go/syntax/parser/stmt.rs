//! Statements.

use super::super::ast::*;
use super::super::lexer::T;
use super::super::pos::Span;
use super::{assign_op, Parser};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Basic,
    LabelOk,
    RangeOk,
}

/// A simple statement before it is placed in the arena, so headers can
/// unwrap conditions without leaving orphan statements behind.
enum Simple {
    Expr(ExprId),
    Stmt(Span, StmtKind),
    Range {
        start: u32,
        key: Option<ExprId>,
        value: Option<ExprId>,
        tok: Option<AssignOp>,
        x: ExprId,
    },
}

impl Parser<'_> {
    pub fn parse_block(&mut self) -> Block {
        let start = self.pos();
        if !self.got(T::LBrace) {
            self.error_expected("{");
            let pos = self.last_end;
            return Block {
                span: Span::new(pos, pos),
                stmts: Vec::new(),
            };
        }
        let stmts = self.parse_stmt_list();
        if !self.got(T::RBrace) {
            self.error_expected("}");
        }
        Block {
            span: self.span_from(start),
            stmts,
        }
    }

    pub fn parse_stmt_list(&mut self) -> Vec<StmtId> {
        let mut list = Vec::new();
        loop {
            match self.tok() {
                T::Case | T::Default | T::RBrace | T::Eof => break,
                T::Semi => {
                    // empty statements between statements carry nothing
                    self.next();
                    continue;
                }
                _ if self.at_decl_boundary() => break,
                _ => {}
            }
            let before = self.p;
            let s = self.parse_stmt();
            list.push(s);
            match self.tok() {
                T::Semi => self.next(),
                T::RBrace | T::Case | T::Default | T::Eof => {}
                _ if self.at_decl_boundary() => {}
                _ => {
                    self.error_expected("; or newline");
                    if self.p == before {
                        self.next();
                    }
                    self.skip_stmt();
                }
            }
        }
        list
    }

    pub fn parse_stmt(&mut self) -> StmtId {
        if !self.enter() {
            self.leave();
            let start = self.pos();
            self.skip_stmt();
            return self.mk_stmt(start, StmtKind::Bad);
        }
        let s = self.parse_stmt_inner();
        self.leave();
        s
    }

    fn parse_stmt_inner(&mut self) -> StmtId {
        let start = self.pos();
        match self.tok() {
            T::Const | T::Type | T::Var => {
                let d = self.parse_gen_decl();
                self.mk_stmt(start, StmtKind::Decl(d))
            }
            T::Ident
            | T::Int
            | T::Float
            | T::Imag
            | T::Char
            | T::Str
            | T::Func
            | T::LParen
            | T::LBrack
            | T::Struct
            | T::Map
            | T::Chan
            | T::Interface
            | T::Add
            | T::Sub
            | T::Mul
            | T::And
            | T::Xor
            | T::Arrow
            | T::Not
            | T::Tilde => {
                let s = self.parse_simple_stmt(Mode::LabelOk);
                self.place(s)
            }
            T::Go | T::Defer => {
                let go = self.tok() == T::Go;
                self.next();
                let x = self.parse_expr();
                if !matches!(
                    self.ekind(self.file.unparen(x)),
                    ExprKind::Call { .. } | ExprKind::Bad
                ) {
                    self.error_at(
                        self.espan(x),
                        "expression in go/defer must be function call",
                    );
                }
                self.mk_stmt(
                    start,
                    if go {
                        StmtKind::Go(x)
                    } else {
                        StmtKind::Defer(x)
                    },
                )
            }
            T::Return => {
                self.next();
                let list = if matches!(self.tok(), T::Semi | T::RBrace | T::Eof) {
                    Vec::new()
                } else {
                    self.parse_expr_list()
                };
                self.mk_stmt(start, StmtKind::Return(list))
            }
            T::Break | T::Continue | T::Goto | T::Fallthrough => {
                let kind = match self.tok() {
                    T::Break => BranchKind::Break,
                    T::Continue => BranchKind::Continue,
                    T::Goto => BranchKind::Goto,
                    _ => BranchKind::Fallthrough,
                };
                self.next();
                let label = (kind != BranchKind::Fallthrough && self.tok() == T::Ident)
                    .then(|| self.parse_ident());
                self.mk_stmt(start, StmtKind::Branch { kind, label })
            }
            T::LBrace => {
                let b = self.parse_block();
                self.mk_stmt(start, StmtKind::Block(b))
            }
            T::If => self.parse_if(),
            T::Switch => self.parse_switch(),
            T::Select => self.parse_select(),
            T::For => self.parse_for(),
            T::Semi => {
                let span = Span::new(start, self.cur().end);
                self.next();
                self.mk_stmt_span(span, StmtKind::Empty)
            }
            T::RBrace => {
                let pos = self.last_end;
                self.mk_stmt_span(Span::new(pos, pos), StmtKind::Empty)
            }
            _ => {
                self.error_expected("statement");
                self.skip_stmt();
                self.mk_stmt(start, StmtKind::Bad)
            }
        }
    }

    fn place(&mut self, s: Simple) -> StmtId {
        match s {
            Simple::Expr(x) => {
                let span = self.espan(x);
                self.mk_stmt_span(span, StmtKind::Expr(x))
            }
            Simple::Stmt(span, kind) => self.mk_stmt_span(span, kind),
            Simple::Range { start, x, .. } => {
                // range outside a for header
                self.error_at(self.span_from(start), "unexpected range");
                let span = self.espan(x);
                self.mk_stmt_span(span, StmtKind::Expr(x))
            }
        }
    }

    fn parse_simple_stmt(&mut self, mode: Mode) -> Simple {
        let start = self.pos();
        if mode == Mode::RangeOk && self.tok() == T::Range {
            self.next();
            let x = self.parse_expr();
            return Simple::Range {
                start,
                key: None,
                value: None,
                tok: None,
                x,
            };
        }
        let lhs = self.parse_expr_list();
        let tok = self.tok();
        if let Some(op) = assign_op(tok) {
            let op_pos = self.pos();
            self.next();
            if mode == Mode::RangeOk
                && self.tok() == T::Range
                && matches!(op, AssignOp::Assign | AssignOp::Define)
            {
                self.next();
                let x = self.parse_expr();
                if lhs.len() > 2 {
                    self.error_at(
                        self.espan(lhs[2]),
                        "range clause permits at most two iteration variables",
                    );
                }
                return Simple::Range {
                    start,
                    key: lhs.first().copied(),
                    value: lhs.get(1).copied(),
                    tok: Some(op),
                    x,
                };
            }
            let rhs = self.parse_expr_list();
            return Simple::Stmt(
                self.span_from(start),
                StmtKind::Assign {
                    lhs,
                    op,
                    op_pos,
                    rhs,
                },
            );
        }
        if lhs.len() > 1 {
            self.error_expected(":= or = or comma");
            return Simple::Stmt(self.span_from(start), StmtKind::Bad);
        }
        let x = lhs[0];
        match tok {
            T::Colon if mode == Mode::LabelOk && matches!(self.ekind(x), ExprKind::Ident(_)) => {
                self.next();
                let ExprKind::Ident(label) = self.ekind(x).clone() else {
                    unreachable!()
                };
                let stmt = if matches!(self.tok(), T::RBrace | T::Eof)
                    || (self.tok() == T::Semi && !self.is_auto_semi())
                {
                    let pos = self.last_end;
                    self.mk_stmt_span(Span::new(pos, pos), StmtKind::Empty)
                } else {
                    while self.is_auto_semi() {
                        self.next();
                    }
                    self.parse_stmt()
                };
                Simple::Stmt(self.span_from(start), StmtKind::Labeled { label, stmt })
            }
            T::Arrow => {
                self.next();
                let value = self.parse_expr();
                Simple::Stmt(self.span_from(start), StmtKind::Send { chan: x, value })
            }
            T::Inc | T::Dec => {
                self.next();
                Simple::Stmt(
                    self.span_from(start),
                    StmtKind::IncDec {
                        x,
                        inc: tok == T::Inc,
                    },
                )
            }
            _ => Simple::Expr(x),
        }
    }

    /// Condition of an if/for header; reports statements used as values.
    fn cond_expr(&mut self, s: Option<Simple>, what: &str) -> ExprId {
        match s {
            Some(Simple::Expr(x)) => x,
            Some(other) => {
                let span = match &other {
                    Simple::Stmt(span, _) => *span,
                    Simple::Range { start, .. } => self.span_from(*start),
                    Simple::Expr(_) => unreachable!(),
                };
                self.error_at(span, format!("cannot use statement as {what}"));
                // keep the statement reachable as a Bad-wrapped expression
                self.mk_span(span, ExprKind::Bad)
            }
            None => {
                self.error_here(format!("missing {what}"));
                self.bad_here()
            }
        }
    }

    /// if chains are parsed iteratively: generated code can have hundreds
    /// of else-if arms.
    fn parse_if(&mut self) -> StmtId {
        let start_of_chain = self.pos();
        let mut arms: Vec<(u32, Option<StmtId>, ExprId, Block)> = Vec::new();
        let mut els = None;
        loop {
            let start = self.pos();
            self.next();
            let lev = std::mem::replace(&mut self.expr_lev, -1);
            let mut init = None;
            let mut cond = None;
            if self.tok() != T::LBrace {
                let mut s = None;
                if self.tok() != T::Semi {
                    s = Some(self.parse_simple_stmt(Mode::Basic));
                }
                if self.tok() == T::Semi {
                    self.next();
                    init = s.map(|s| self.place(s));
                    if self.tok() != T::LBrace {
                        cond = Some(self.parse_simple_stmt(Mode::Basic));
                    }
                } else {
                    cond = s;
                }
            }
            let cond = self.cond_expr(cond, "condition");
            self.expr_lev = lev;
            let then = self.parse_block();
            arms.push((start, init, cond, then));
            if !self.got(T::Else) {
                break;
            }
            match self.tok() {
                T::If => continue,
                T::LBrace => {
                    let s = self.pos();
                    let b = self.parse_block();
                    els = Some(self.mk_stmt(s, StmtKind::Block(b)));
                }
                _ => self.error_expected("if statement or block"),
            }
            break;
        }
        let mut last = None;
        for (start, init, cond, then) in arms.into_iter().rev() {
            let id = self.mk_stmt(
                start,
                StmtKind::If {
                    init,
                    cond,
                    then,
                    els,
                },
            );
            els = Some(id);
            last = Some(id);
        }
        last.unwrap_or_else(|| self.mk_stmt(start_of_chain, StmtKind::Bad))
    }

    /// Header of switch and for: [init ;] [rest], with expr_lev = -1.
    fn parse_header(&mut self, mode: Mode) -> (Option<Simple>, Option<Simple>, bool) {
        let mut s1 = None;
        let mut s2 = None;
        let mut semi = false;
        if self.tok() != T::LBrace {
            if self.tok() != T::Semi {
                s2 = Some(self.parse_simple_stmt(mode));
            }
            if self.tok() == T::Semi && !matches!(s2, Some(Simple::Range { .. })) {
                semi = true;
                self.next();
                s1 = s2.take();
                if self.tok() != T::LBrace && self.tok() != T::Semi {
                    s2 = Some(self.parse_simple_stmt(Mode::Basic));
                }
            }
        }
        (s1, s2, semi)
    }

    fn parse_switch(&mut self) -> StmtId {
        let start = self.pos();
        self.next();
        let lev = std::mem::replace(&mut self.expr_lev, -1);
        let (s1, s2, _) = self.parse_header(Mode::Basic);
        self.expr_lev = lev;
        let init = s1.map(|s| self.place(s));
        // x.(type) or bind := x.(type)
        let mut guard: Option<(Option<Ident>, ExprId)> = None;
        match &s2 {
            Some(Simple::Expr(x)) => {
                if let ExprKind::TypeAssert {
                    x: operand,
                    ty: None,
                } = self.ekind(*x)
                {
                    guard = Some((None, *operand));
                }
            }
            Some(Simple::Stmt(
                _,
                StmtKind::Assign {
                    lhs,
                    op: AssignOp::Define,
                    rhs,
                    ..
                },
            )) if lhs.len() == 1 && rhs.len() == 1 => {
                if let (
                    ExprKind::Ident(bind),
                    ExprKind::TypeAssert {
                        x: operand,
                        ty: None,
                    },
                ) = (self.ekind(lhs[0]), self.ekind(rhs[0]))
                {
                    guard = Some((Some(bind.clone()), *operand));
                }
            }
            _ => {}
        }
        let tag = if guard.is_some() {
            None
        } else {
            match s2 {
                Some(Simple::Expr(x)) => Some(x),
                Some(other) => Some(self.cond_expr(Some(other), "switch expression")),
                None => None,
            }
        };
        let body_start = self.pos();
        let mut clauses = Vec::new();
        let body = if self.got(T::LBrace) {
            while !matches!(self.tok(), T::RBrace | T::Eof) && !self.at_decl_boundary() {
                if matches!(self.tok(), T::Case | T::Default) {
                    clauses.push(self.parse_case_clause());
                } else {
                    self.error_expected("case or default or }");
                    self.skip_stmt();
                }
            }
            if !self.got(T::RBrace) {
                self.error_expected("}");
            }
            self.span_from(body_start)
        } else {
            self.error_expected("{");
            Span::new(self.last_end, self.last_end)
        };
        let kind = match guard {
            Some((bind, x)) => StmtKind::TypeSwitch {
                init,
                bind,
                x,
                body,
                clauses,
            },
            None => StmtKind::Switch {
                init,
                tag,
                body,
                clauses,
            },
        };
        self.mk_stmt(start, kind)
    }

    fn parse_case_clause(&mut self) -> CaseClause {
        let start = self.pos();
        let default = self.tok() == T::Default;
        self.next();
        let list = if default {
            Vec::new()
        } else {
            self.parse_expr_list()
        };
        let colon = self.expect(T::Colon, ":");
        let body = self.parse_stmt_list();
        CaseClause {
            span: self.span_from(start),
            default,
            list,
            colon,
            body,
        }
    }

    fn parse_select(&mut self) -> StmtId {
        let start = self.pos();
        self.next();
        let body_start = self.pos();
        let mut clauses = Vec::new();
        let body = if self.got(T::LBrace) {
            while !matches!(self.tok(), T::RBrace | T::Eof) && !self.at_decl_boundary() {
                let cstart = self.pos();
                match self.tok() {
                    T::Case => {
                        self.next();
                        let s = self.parse_simple_stmt(Mode::Basic);
                        let comm = Some(self.place(s));
                        let colon = self.expect(T::Colon, ":");
                        let body = self.parse_stmt_list();
                        clauses.push(CommClause {
                            span: self.span_from(cstart),
                            comm,
                            colon,
                            body,
                        });
                    }
                    T::Default => {
                        self.next();
                        let colon = self.expect(T::Colon, ":");
                        let body = self.parse_stmt_list();
                        clauses.push(CommClause {
                            span: self.span_from(cstart),
                            comm: None,
                            colon,
                            body,
                        });
                    }
                    _ => {
                        self.error_expected("case or default or }");
                        self.skip_stmt();
                    }
                }
            }
            if !self.got(T::RBrace) {
                self.error_expected("}");
            }
            self.span_from(body_start)
        } else {
            self.error_expected("{");
            Span::new(self.last_end, self.last_end)
        };
        self.mk_stmt(start, StmtKind::Select { body, clauses })
    }

    fn parse_for(&mut self) -> StmtId {
        let start = self.pos();
        self.next();
        let lev = std::mem::replace(&mut self.expr_lev, -1);
        let (s1, s2, semi) = self.parse_header(Mode::RangeOk);
        let mut post = None;
        if semi {
            // for init; cond; post
            if !self.got(T::Semi) {
                if self.tok() != T::LBrace {
                    self.error_expected(";");
                }
            } else if self.tok() != T::LBrace {
                let s = self.parse_simple_stmt(Mode::Basic);
                post = Some(s);
            }
        }
        self.expr_lev = lev;
        if let (
            false,
            Some(Simple::Range {
                start: _,
                key,
                value,
                tok,
                x,
            }),
        ) = (semi, &s2)
        {
            let (key, value, tok, x) = (*key, *value, *tok, *x);
            let body = self.parse_block();
            return self.mk_stmt(
                start,
                StmtKind::Range {
                    key,
                    value,
                    tok,
                    x,
                    body,
                },
            );
        }
        let init = s1.map(|s| self.place(s));
        let cond = s2.map(|s| self.cond_expr(Some(s), "for condition"));
        let post = post.map(|s| self.place(s));
        if let Some(p) = post {
            if matches!(
                self.file.stmt(p).kind,
                StmtKind::Assign {
                    op: AssignOp::Define,
                    ..
                }
            ) {
                self.error_at(
                    self.file.stmt(p).span,
                    "cannot declare in post statement of for loop",
                );
            }
        }
        let body = self.parse_block();
        self.mk_stmt(
            start,
            StmtKind::For {
                init,
                cond,
                post,
                body,
            },
        )
    }
}
