//! Types, signatures and parameter lists.

use super::super::ast::*;
use super::super::lexer::T;
use super::super::pos::Span;
use super::{starts_type, Parser};

/// One entry of a parameter list before grouping is decided.
pub(crate) enum Param {
    /// name Type
    Named(Ident, ExprId),
    /// A type, or a lone identifier that may be a name.
    Type(ExprId),
}

impl Parser<'_> {
    pub fn parse_type(&mut self) -> ExprId {
        if !self.enter() {
            self.leave();
            let bad = self.bad_here();
            self.next();
            return bad;
        }
        let x = self.parse_type_inner();
        self.leave();
        x
    }

    fn parse_type_inner(&mut self) -> ExprId {
        let start = self.pos();
        match self.tok() {
            T::Ident => self.parse_type_name(),
            T::LParen => {
                self.next();
                let x = self.parse_type();
                self.expect_closing(T::RParen, ")");
                self.mk(start, ExprKind::Paren(x))
            }
            T::LBrack => {
                self.next();
                if self.got(T::RBrack) {
                    let elem = self.parse_type();
                    return self.mk(start, ExprKind::ArrayType { len: None, elem });
                }
                let len = if self.tok() == T::Ellipsis && self.peek(1) == T::RBrack {
                    let p = self.pos();
                    self.next();
                    self.mk(p, ExprKind::Ellipsis(None))
                } else {
                    self.expr_lev += 1;
                    let len = self.parse_expr();
                    self.expr_lev -= 1;
                    len
                };
                self.expect_closing(T::RBrack, "]");
                let elem = self.parse_type();
                self.mk(
                    start,
                    ExprKind::ArrayType {
                        len: Some(len),
                        elem,
                    },
                )
            }
            T::Struct => self.parse_struct_type(),
            T::Interface => self.parse_interface_type(),
            T::Func => {
                let ft = self.parse_func_type();
                self.mk(start, ExprKind::FuncType(Box::new(ft)))
            }
            T::Map => {
                self.next();
                self.expect(T::LBrack, "[");
                let key = self.parse_type();
                self.expect_closing(T::RBrack, "]");
                let value = self.parse_type();
                self.mk(start, ExprKind::MapType { key, value })
            }
            T::Chan => {
                self.next();
                let dir = if self.got(T::Arrow) {
                    ChanDir::Send
                } else {
                    ChanDir::Both
                };
                let value = self.parse_type();
                self.mk(start, ExprKind::ChanType { dir, value })
            }
            T::Arrow => {
                self.next();
                if self.tok() != T::Chan {
                    self.error_expected("chan");
                    return self.parse_type();
                }
                self.next();
                let value = self.parse_type();
                self.mk(
                    start,
                    ExprKind::ChanType {
                        dir: ChanDir::Recv,
                        value,
                    },
                )
            }
            T::Mul => {
                self.next();
                let x = self.parse_type();
                self.mk(start, ExprKind::Star(x))
            }
            _ => {
                self.error_expected("type");
                self.bad_here()
            }
        }
    }

    /// T, pkg.T, optionally instantiated: T[A, B].
    pub fn parse_type_name(&mut self) -> ExprId {
        let start = self.pos();
        let id = self.parse_ident();
        let mut x = self.ident_expr(id);
        if self.tok() == T::Period {
            self.next();
            let sel = self.parse_ident();
            x = self.mk(start, ExprKind::Selector { x, sel });
        }
        if self.tok() == T::LBrack {
            x = self.parse_type_args(x);
        }
        x
    }

    /// [A, B] after a generic type name.
    pub fn parse_type_args(&mut self, x: ExprId) -> ExprId {
        let start = self.espan(x).start;
        self.next();
        self.expr_lev += 1;
        let mut indices = Vec::new();
        while !matches!(self.tok(), T::RBrack | T::Eof | T::Semi | T::RBrace) {
            indices.push(self.parse_type());
            if !self.got(T::Comma) {
                break;
            }
        }
        self.expr_lev -= 1;
        self.expect_closing(T::RBrack, "]");
        if indices.is_empty() {
            self.error_at(self.span_from(start), "expected type argument list");
        }
        self.mk(start, ExprKind::Index { x, indices })
    }

    /// Union of type terms in constraints: ~int | string | T.
    pub fn parse_type_elem(&mut self) -> ExprId {
        let mut x = self.parse_type_term();
        while self.tok() == T::Or {
            let op_pos = self.pos();
            self.next();
            let y = self.parse_type_term();
            let span = self.espan(x).to(self.espan(y));
            x = self.mk_span(
                span,
                ExprKind::Binary {
                    op: BinaryOp::Or,
                    op_pos,
                    x,
                    y,
                },
            );
        }
        x
    }

    fn parse_type_term(&mut self) -> ExprId {
        let start = self.pos();
        if self.got(T::Tilde) {
            let x = self.parse_type();
            return self.mk(
                start,
                ExprKind::Unary {
                    op: UnaryOp::Tilde,
                    x,
                },
            );
        }
        self.parse_type()
    }

    /// func [params] [results] (the keyword is the current token).
    pub fn parse_func_type(&mut self) -> FuncType {
        let start = self.pos();
        self.expect(T::Func, "func");
        let type_params = if self.tok() == T::LBrack {
            // func[T any]() is not Go; parse it to keep going.
            let tp = self.parse_param_list(T::RBrack, true);
            self.error_at(tp.span, "function type must have no type parameters");
            Some(tp)
        } else {
            None
        };
        let (params, results) = self.parse_signature();
        FuncType {
            span: self.span_from(start),
            type_params,
            params,
            results,
        }
    }

    /// (params) results
    pub fn parse_signature(&mut self) -> (FieldList, Option<FieldList>) {
        let params = if self.tok() == T::LParen {
            self.parse_param_list(T::RParen, false)
        } else {
            self.error_expected("(");
            let pos = self.pos();
            FieldList {
                span: Span::new(pos, pos),
                list: Vec::new(),
            }
        };
        let results = self.parse_results();
        (params, results)
    }

    fn parse_results(&mut self) -> Option<FieldList> {
        if self.tok() == T::LParen {
            return Some(self.parse_param_list(T::RParen, false));
        }
        if starts_type(self.tok()) && self.tok() != T::LParen {
            let ty = self.parse_type();
            let span = self.espan(ty);
            let field = Field {
                doc: None,
                names: Vec::new(),
                ty,
                tag: None,
                comment: None,
                span,
            };
            return Some(FieldList {
                span,
                list: vec![field],
            });
        }
        None
    }

    /// ( params ) or [ type params ]; the opening token is current.
    pub fn parse_param_list(&mut self, close: T, type_params: bool) -> FieldList {
        let start = self.pos();
        self.next();
        self.parse_param_list_rest(start, close, type_params, None)
    }

    /// Rest of a parameter list after its opening token; first is an entry
    /// already parsed by the caller (generic type declarations).
    pub fn parse_param_list_rest(
        &mut self,
        start: u32,
        close: T,
        type_params: bool,
        first: Option<Param>,
    ) -> FieldList {
        self.expr_lev += 1;
        let mut entries: Vec<Param> = Vec::new();
        let mut more = true;
        if let Some(first) = first {
            entries.push(first);
            more = self.got(T::Comma);
        }
        while more
            && !matches!(self.tok(), T::Eof | T::LBrace | T::RBrace | T::Semi)
            && self.tok() != close
        {
            let before = self.p;
            entries.push(self.parse_param_entry(close, type_params));
            if self.p == before {
                self.next();
            }
            more = self.got(T::Comma);
        }
        self.expr_lev -= 1;
        self.expect_closing(close, if close == T::RParen { ")" } else { "]" });
        let span = self.span_from(start);
        let list = self.group_params(entries, type_params);
        if type_params && list.is_empty() {
            self.error_at(span, "empty type parameter list");
        }
        FieldList { span, list }
    }

    fn parse_param_entry(&mut self, close: T, type_params: bool) -> Param {
        if self.tok() == T::Ident {
            let start = self.pos();
            let name = self.parse_ident();
            match self.tok() {
                T::Period => {
                    self.next();
                    let x = self.ident_expr(name);
                    let sel = self.parse_ident();
                    let mut x = self.mk(start, ExprKind::Selector { x, sel });
                    if self.tok() == T::LBrack {
                        x = self.parse_type_args(x);
                    }
                    return Param::Type(self.param_type_rest(x, type_params));
                }
                T::LBrack => {
                    return match self.parse_array_field_or_instance(name) {
                        Param::Named(n, ty) => {
                            Param::Named(n, self.param_type_rest(ty, type_params))
                        }
                        Param::Type(ty) => Param::Type(self.param_type_rest(ty, type_params)),
                    };
                }
                T::Ellipsis => {
                    let ty = self.parse_variadic();
                    return Param::Named(name, ty);
                }
                T::Comma => {}
                k if k == close => {}
                k if starts_type(k) || k == T::Tilde => {
                    let ty = if type_params {
                        self.parse_type_elem()
                    } else {
                        self.parse_type()
                    };
                    return Param::Named(name, ty);
                }
                _ => {}
            }
            let x = self.ident_expr(name);
            return Param::Type(self.param_type_rest(x, type_params));
        }
        if self.tok() == T::Ellipsis {
            return Param::Type(self.parse_variadic());
        }
        let ty = if type_params {
            self.parse_type_elem()
        } else {
            self.parse_type()
        };
        Param::Type(ty)
    }

    /// A constraint may continue with | after its first term.
    fn param_type_rest(&mut self, x: ExprId, type_params: bool) -> ExprId {
        if !type_params || self.tok() != T::Or {
            return x;
        }
        let mut x = x;
        while self.tok() == T::Or {
            let op_pos = self.pos();
            self.next();
            let y = self.parse_type_term();
            let span = self.espan(x).to(self.espan(y));
            x = self.mk_span(
                span,
                ExprKind::Binary {
                    op: BinaryOp::Or,
                    op_pos,
                    x,
                    y,
                },
            );
        }
        x
    }

    fn parse_variadic(&mut self) -> ExprId {
        let start = self.pos();
        self.next();
        let elem = self.parse_type();
        self.mk(start, ExprKind::Ellipsis(Some(elem)))
    }

    /// After name [: either name []T / name [N]T or the instance name[A, B].
    pub fn parse_array_field_or_instance(&mut self, name: Ident) -> Param {
        let start = name.span.start;
        self.next();
        if self.got(T::RBrack) {
            let elem = self.parse_type();
            let ty = self.mk(start, ExprKind::ArrayType { len: None, elem });
            return Param::Named(name, self.fix_start(ty));
        }
        let mut args = Vec::new();
        self.expr_lev += 1;
        if self.tok() == T::Ellipsis && self.peek(1) == T::RBrack {
            let p = self.pos();
            self.next();
            args.push(self.mk(p, ExprKind::Ellipsis(None)));
        } else {
            while !matches!(self.tok(), T::RBrack | T::Eof | T::Semi | T::RBrace) {
                args.push(self.parse_type_or_expr());
                if !self.got(T::Comma) {
                    break;
                }
            }
        }
        self.expr_lev -= 1;
        let rbrack = self.expect_closing(T::RBrack, "]");
        if args.len() == 1 && (starts_type(self.tok()) || self.tok() == T::LParen) {
            let elem = self.parse_type();
            let lbrack = self.espan(args[0]).start.min(rbrack);
            let span = Span::new(self.bracket_before(lbrack), self.espan(elem).end);
            let ty = self.mk_span(
                span,
                ExprKind::ArrayType {
                    len: Some(args[0]),
                    elem,
                },
            );
            return Param::Named(name, ty);
        }
        let x = self.ident_expr(name);
        Param::Type(self.mk(start, ExprKind::Index { x, indices: args }))
    }

    /// The ArrayType of name []T starts at its [, not at the name.
    fn fix_start(&mut self, ty: ExprId) -> ExprId {
        let ExprKind::ArrayType { elem, .. } = *self.ekind(ty) else {
            return ty;
        };
        let end = self.espan(elem).end;
        let lbrack = self.bracket_before(self.espan(elem).start);
        self.file.exprs[ty.0 as usize].span = Span::new(lbrack, end);
        ty
    }

    /// Offset of the last [ token starting before offset.
    fn bracket_before(&self, offset: u32) -> u32 {
        self.toks[..self.p]
            .iter()
            .rev()
            .find(|t| t.kind == T::LBrack && t.start < offset)
            .map_or(offset, |t| t.start)
    }

    /// Decide between all-types and named groups (a, b int, c string).
    fn group_params(&mut self, entries: Vec<Param>, type_params: bool) -> Vec<Field> {
        let named = type_params || entries.iter().any(|e| matches!(e, Param::Named(..)));
        let mut list = Vec::new();
        if !named {
            for e in entries {
                if let Param::Type(ty) = e {
                    let span = self.espan(ty);
                    list.push(Field {
                        doc: None,
                        names: Vec::new(),
                        ty,
                        tag: None,
                        comment: None,
                        span,
                    });
                }
            }
            return list;
        }
        let mut pending: Vec<Ident> = Vec::new();
        for e in entries {
            match e {
                Param::Named(name, ty) => {
                    pending.push(name);
                    let names = std::mem::take(&mut pending);
                    let span = names[0].span.to(self.espan(ty));
                    list.push(Field {
                        doc: None,
                        names,
                        ty,
                        tag: None,
                        comment: None,
                        span,
                    });
                }
                Param::Type(ty) => match self.ekind(ty) {
                    ExprKind::Ident(id) => pending.push(id.clone()),
                    _ => {
                        let span = self.espan(ty);
                        self.error_at(span, "mixed named and unnamed parameters");
                        list.push(Field {
                            doc: None,
                            names: Vec::new(),
                            ty,
                            tag: None,
                            comment: None,
                            span,
                        });
                    }
                },
            }
        }
        if !pending.is_empty() {
            let last = pending[pending.len() - 1].span;
            self.error_at(
                last,
                if type_params {
                    "missing type constraint"
                } else {
                    "missing parameter type"
                },
            );
            let ty = self.mk_span(Span::new(last.end, last.end), ExprKind::Bad);
            let span = pending[0].span.to(last);
            list.push(Field {
                doc: None,
                names: pending,
                ty,
                tag: None,
                comment: None,
                span,
            });
        }
        list
    }
}

impl Parser<'_> {
    pub fn parse_struct_type(&mut self) -> ExprId {
        let start = self.pos();
        self.next();
        let mut open = self.pos();
        let mut list = Vec::new();
        if self.got(T::LBrace) {
            while !matches!(self.tok(), T::RBrace | T::Eof) {
                if self.at_decl_boundary() {
                    break;
                }
                let before = self.p;
                if let Some(f) = self.parse_field_decl() {
                    list.push(f);
                }
                self.end_member(before);
            }
            self.expect(T::RBrace, "}");
        } else {
            self.error_expected("{");
            open = self.last_end;
        }
        let span = self.span_from(open);
        self.mk(start, ExprKind::StructType(FieldList { span, list }))
    }

    /// After a field or interface element: require ; or }, else resync.
    fn end_member(&mut self, before: usize) {
        if self.got(T::Semi) || self.tok() == T::RBrace {
            return;
        }
        self.error_expected("; or }");
        if self.p == before {
            self.next();
        }
        while !matches!(self.tok(), T::Semi | T::RBrace | T::Eof) && !self.at_decl_boundary() {
            self.next();
        }
        self.got(T::Semi);
    }

    fn parse_field_decl(&mut self) -> Option<Field> {
        let doc = self.lead_comment();
        let start = self.pos();
        let (names, ty) = match self.tok() {
            T::Ident => {
                let name = self.parse_ident();
                match self.tok() {
                    T::Period => {
                        self.next();
                        let x = self.ident_expr(name);
                        let sel = self.parse_ident();
                        let mut x = self.mk(start, ExprKind::Selector { x, sel });
                        if self.tok() == T::LBrack {
                            x = self.parse_type_args(x);
                        }
                        (Vec::new(), x)
                    }
                    T::LBrack => match self.parse_array_field_or_instance(name) {
                        super::types::Param::Named(n, ty) => (vec![n], ty),
                        super::types::Param::Type(ty) => (Vec::new(), ty),
                    },
                    T::Str | T::Semi | T::RBrace => (Vec::new(), self.ident_expr(name)),
                    _ => {
                        let mut names = vec![name];
                        while self.got(T::Comma) {
                            names.push(self.parse_ident());
                        }
                        (names, self.parse_type())
                    }
                }
            }
            T::Mul => {
                self.next();
                let x = self.parse_type_name();
                (Vec::new(), self.mk(start, ExprKind::Star(x)))
            }
            T::LParen => {
                self.error_here("cannot parenthesize embedded type");
                (Vec::new(), self.parse_type())
            }
            _ => {
                self.error_expected("field name or embedded type");
                return None;
            }
        };
        let tag = if self.tok() == T::Str {
            Some(self.parse_basic_lit())
        } else {
            None
        };
        let comment = self.line_comment();
        Some(Field {
            doc,
            names,
            ty,
            tag,
            comment,
            span: self.span_from(start),
        })
    }

    pub fn parse_interface_type(&mut self) -> ExprId {
        let start = self.pos();
        self.next();
        let mut open = self.pos();
        let mut list = Vec::new();
        if self.got(T::LBrace) {
            while !matches!(self.tok(), T::RBrace | T::Eof) {
                if self.at_decl_boundary() {
                    break;
                }
                let before = self.p;
                let doc = self.lead_comment();
                let fstart = self.pos();
                if self.tok() == T::Ident && self.peek(1) == T::LParen {
                    let name = self.parse_ident();
                    let sig_start = self.pos();
                    let (params, results) = self.parse_signature();
                    let ft = FuncType {
                        span: self.span_from(sig_start),
                        type_params: None,
                        params,
                        results,
                    };
                    let ty = self.mk(sig_start, ExprKind::FuncType(Box::new(ft)));
                    let comment = self.line_comment();
                    list.push(Field {
                        doc,
                        names: vec![name],
                        ty,
                        tag: None,
                        comment,
                        span: self.span_from(fstart),
                    });
                } else if starts_type(self.tok()) || self.tok() == T::Tilde {
                    let ty = self.parse_type_elem();
                    let comment = self.line_comment();
                    list.push(Field {
                        doc,
                        names: Vec::new(),
                        ty,
                        tag: None,
                        comment,
                        span: self.span_from(fstart),
                    });
                } else {
                    self.error_expected("method or embedded type");
                }
                self.end_member(before);
            }
            self.expect(T::RBrace, "}");
        } else {
            self.error_expected("{");
            open = self.last_end;
        }
        let span = self.span_from(open);
        self.mk(start, ExprKind::InterfaceType(FieldList { span, list }))
    }
}
