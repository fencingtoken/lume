//! Expressions, including types in operand position.

use super::super::ast::*;
use super::super::lexer::T;
use super::super::pos::Span;
use super::{binary_op, Parser};

impl Parser<'_> {
    pub fn parse_expr(&mut self) -> ExprId {
        self.parse_binary(1)
    }

    pub fn parse_expr_list(&mut self) -> Vec<ExprId> {
        let mut list = vec![self.parse_expr()];
        while self.got(T::Comma) {
            list.push(self.parse_expr());
        }
        list
    }

    pub fn parse_binary(&mut self, prec1: u8) -> ExprId {
        let x = self.parse_unary();
        self.parse_binary_rest(x, prec1)
    }

    /// Continue a binary expression whose left operand is already parsed.
    pub fn parse_binary_rest(&mut self, mut x: ExprId, prec1: u8) -> ExprId {
        loop {
            let Some(op) = binary_op(self.tok()) else {
                return x;
            };
            let prec = op.precedence();
            if prec < prec1 {
                return x;
            }
            let op_pos = self.pos();
            self.next();
            let y = self.parse_binary(prec + 1);
            let span = self.espan(x).to(self.espan(y));
            x = self.mk_span(span, ExprKind::Binary { op, op_pos, x, y });
        }
    }

    pub fn parse_unary(&mut self) -> ExprId {
        if !self.enter() {
            self.leave();
            let bad = self.bad_here();
            self.next();
            return bad;
        }
        let x = self.parse_unary_inner();
        self.leave();
        x
    }

    fn parse_unary_inner(&mut self) -> ExprId {
        let start = self.pos();
        let op = match self.tok() {
            T::Add => UnaryOp::Pos,
            T::Sub => UnaryOp::Neg,
            T::Not => UnaryOp::Not,
            T::Xor => UnaryOp::Xor,
            T::And => UnaryOp::Addr,
            T::Tilde => UnaryOp::Tilde,
            T::Arrow if self.peek(1) == T::Chan => {
                let ty = self.parse_type();
                return self.parse_primary_rest(ty);
            }
            T::Arrow => UnaryOp::Recv,
            T::Mul => {
                self.next();
                let x = self.parse_unary();
                return self.mk(start, ExprKind::Star(x));
            }
            _ => return self.parse_primary(),
        };
        self.next();
        let x = self.parse_unary();
        self.mk(start, ExprKind::Unary { op, x })
    }

    pub fn parse_primary(&mut self) -> ExprId {
        let x = self.parse_operand();
        self.parse_primary_rest(x)
    }

    fn parse_operand(&mut self) -> ExprId {
        let start = self.pos();
        match self.tok() {
            T::Ident => {
                let id = self.parse_ident();
                self.ident_expr(id)
            }
            T::Int | T::Float | T::Imag | T::Char | T::Str => {
                let lit = self.parse_basic_lit();
                self.mk(start, ExprKind::BasicLit(lit))
            }
            T::LParen => {
                self.next();
                self.expr_lev += 1;
                let x = self.parse_expr();
                self.expr_lev -= 1;
                self.expect_closing(T::RParen, ")");
                self.mk(start, ExprKind::Paren(x))
            }
            T::Func => self.parse_func_type_or_lit(),
            T::LBrack | T::Struct | T::Map | T::Chan | T::Interface => self.parse_type(),
            _ => {
                self.error_expected("expression");
                self.bad_here()
            }
        }
    }

    pub fn parse_basic_lit(&mut self) -> BasicLit {
        let t = *self.cur();
        let kind = match t.kind {
            T::Int => LitKind::Int,
            T::Float => LitKind::Float,
            T::Imag => LitKind::Imag,
            T::Char => LitKind::Char,
            _ => LitKind::String,
        };
        let raw = self.text().to_string();
        self.next();
        BasicLit {
            kind,
            raw,
            span: Span::new(t.start, t.end),
        }
    }

    fn parse_func_type_or_lit(&mut self) -> ExprId {
        let start = self.pos();
        let ty = self.parse_func_type();
        if self.tok() != T::LBrace {
            return self.mk(start, ExprKind::FuncType(Box::new(ty)));
        }
        let body = self.parse_body();
        self.mk(
            start,
            ExprKind::FuncLit {
                ty: Box::new(ty),
                body,
            },
        )
    }

    /// Function body: resets the header context so composite literals work
    /// inside closures that appear in if/for/switch headers.
    pub fn parse_body(&mut self) -> Block {
        if self.options.skip_bodies && self.func_depth == 0 {
            let span = self.skip_braces();
            return Block {
                span,
                stmts: Vec::new(),
            };
        }
        let lev = std::mem::replace(&mut self.expr_lev, 0);
        self.func_depth += 1;
        let body = self.parse_block();
        self.func_depth -= 1;
        self.expr_lev = lev;
        body
    }

    /// Selectors, index/slice/instantiation, calls, type assertions and
    /// composite literals after an operand.
    pub fn parse_primary_rest(&mut self, mut x: ExprId) -> ExprId {
        loop {
            let start = self.espan(x).start;
            match self.tok() {
                T::Period => {
                    self.next();
                    match self.tok() {
                        T::Ident => {
                            let sel = self.parse_ident();
                            x = self.mk(start, ExprKind::Selector { x, sel });
                        }
                        T::LParen => {
                            self.next();
                            let ty = if self.got(T::Type) {
                                None
                            } else {
                                Some(self.parse_type())
                            };
                            self.expect_closing(T::RParen, ")");
                            x = self.mk(start, ExprKind::TypeAssert { x, ty });
                        }
                        _ => {
                            // x. while typing: keep x.<empty> so the
                            // operand still resolves.
                            self.error_expected("selector or type assertion");
                            let pos = self.last_end;
                            let sel = Ident {
                                name: String::new(),
                                span: Span::new(pos, pos),
                            };
                            x = self.mk(start, ExprKind::Selector { x, sel });
                        }
                    }
                }
                T::LBrack => x = self.parse_index_or_slice(x),
                T::LParen => x = self.parse_call(x),
                T::LBrace => {
                    let t = self.file.unparen(x);
                    let complit = match self.ekind(t) {
                        ExprKind::Bad
                        | ExprKind::Ident(_)
                        | ExprKind::Selector { .. }
                        | ExprKind::Index { .. } => self.expr_lev >= 0,
                        ExprKind::ArrayType { .. }
                        | ExprKind::StructType(_)
                        | ExprKind::MapType { .. } => true,
                        _ => false,
                    };
                    if !complit {
                        return x;
                    }
                    if t != x {
                        self.error_at(
                            self.espan(x),
                            "cannot parenthesize type in composite literal",
                        );
                    }
                    x = self.parse_literal_value(Some(x));
                }
                _ => return x,
            }
        }
    }

    fn parse_index_or_slice(&mut self, x: ExprId) -> ExprId {
        let start = self.espan(x).start;
        self.next();
        self.expr_lev += 1;
        let mut idx: [Option<ExprId>; 3] = [None; 3];
        let mut colons = 0;
        if self.tok() != T::Colon {
            idx[0] = Some(self.parse_type_or_expr());
        }
        let mut list = Vec::new();
        while self.tok() == T::Colon && colons < 2 {
            colons += 1;
            self.next();
            if !matches!(self.tok(), T::Colon | T::RBrack | T::Eof) {
                idx[colons] = Some(self.parse_expr());
            }
        }
        if colons == 0 {
            list.extend(idx[0]);
            while self.got(T::Comma) {
                if self.tok() == T::RBrack {
                    break;
                }
                list.push(self.parse_type_or_expr());
            }
        }
        self.expr_lev -= 1;
        self.expect_closing(T::RBrack, "]");
        if colons == 0 {
            if list.is_empty() {
                self.error_at(self.span_from(start), "expected operand");
                list.push(self.bad_here());
            }
            return self.mk(start, ExprKind::Index { x, indices: list });
        }
        let three = colons == 2;
        if three && (idx[1].is_none() || idx[2].is_none()) {
            self.error_at(
                self.span_from(start),
                "middle and final index required in 3-index slice",
            );
        }
        self.mk(
            start,
            ExprKind::Slice {
                x,
                low: idx[0],
                high: idx[1],
                max: idx[2],
                three,
            },
        )
    }

    /// Expression or type (types are operands, plus ...T is never valid
    /// here, so this is parse_expr with a clearer name at call sites).
    pub fn parse_type_or_expr(&mut self) -> ExprId {
        self.parse_expr()
    }

    fn parse_call(&mut self, fun: ExprId) -> ExprId {
        let start = self.espan(fun).start;
        self.next();
        self.expr_lev += 1;
        let mut args = Vec::new();
        let mut ellipsis = None;
        while !matches!(self.tok(), T::RParen | T::Eof | T::RBrace | T::Semi) && ellipsis.is_none()
        {
            if self.at_decl_boundary() {
                break;
            }
            let before = self.p;
            args.push(self.parse_type_or_expr());
            if self.tok() == T::Ellipsis {
                ellipsis = Some(self.pos());
                self.next();
            }
            if !self.got(T::Comma) {
                if self.p == before {
                    self.next();
                }
                if !matches!(self.tok(), T::RParen | T::Eof)
                    && !(self.is_auto_semi() && self.peek(1) == T::RParen)
                {
                    self.error_expected(", or )");
                    continue;
                }
                break;
            }
        }
        self.expr_lev -= 1;
        self.expect_closing(T::RParen, ")");
        self.mk(
            start,
            ExprKind::Call {
                fun,
                args,
                ellipsis,
            },
        )
    }

    /// { elements } of a composite literal; ty None for elided inner types.
    pub fn parse_literal_value(&mut self, ty: Option<ExprId>) -> ExprId {
        if !self.enter() {
            self.leave();
            let start = self.pos();
            self.skip_braces();
            return self.mk(start, ExprKind::Bad);
        }
        let x = self.parse_literal_value_inner(ty);
        self.leave();
        x
    }

    fn parse_literal_value_inner(&mut self, ty: Option<ExprId>) -> ExprId {
        let start = ty.map_or(self.pos(), |t| self.espan(t).start);
        let lbrace = self.expect(T::LBrace, "{");
        self.expr_lev += 1;
        let mut elts = Vec::new();
        while !matches!(self.tok(), T::RBrace | T::Eof) {
            if self.at_decl_boundary() {
                break;
            }
            let before = self.p;
            let mut e = self.parse_element();
            if self.tok() == T::Colon {
                self.next();
                let value = self.parse_element();
                let span = self.espan(e).to(self.espan(value));
                e = self.mk_span(span, ExprKind::KeyValue { key: e, value });
            }
            elts.push(e);
            if !self.got(T::Comma) {
                if self.tok() != T::RBrace && !(self.is_auto_semi() && self.peek(1) == T::RBrace) {
                    self.error_expected(", or }");
                    if self.p == before || !self.is_auto_semi() {
                        // unrecoverable element: stop at the brace level
                        if self.p == before {
                            self.next();
                        }
                        continue;
                    }
                    self.next();
                    continue;
                }
                break;
            }
        }
        self.expr_lev -= 1;
        self.expect_closing(T::RBrace, "}");
        self.mk(start, ExprKind::CompositeLit { ty, lbrace, elts })
    }

    fn parse_element(&mut self) -> ExprId {
        if self.tok() == T::LBrace {
            self.parse_literal_value(None)
        } else {
            self.parse_expr()
        }
    }
}
