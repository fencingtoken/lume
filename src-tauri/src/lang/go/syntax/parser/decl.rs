//! File structure and declarations.

use super::super::ast::*;
use super::super::lexer::T;
use super::super::pos::Span;
use super::types::Param;
use super::Parser;

impl Parser<'_> {
    pub fn parse_file(&mut self) {
        self.scan_build_constraints();
        while self.tok() == T::Semi {
            self.next();
        }
        if self.tok() == T::Package {
            self.file.doc = self.lead_comment();
            let kw = Span::new(self.pos(), self.cur().end);
            self.next();
            self.file.package = Some(kw);
            let name = self.parse_ident();
            if !name.name.is_empty() {
                self.file.name = Some(name);
            }
            self.expect_semi();
        } else {
            self.error_expected("package clause");
        }
        while self.tok() != T::Eof {
            let start = self.pos();
            let before = self.p;
            match self.tok() {
                T::Semi => {
                    self.next();
                    continue;
                }
                T::Import => {
                    let d = self.parse_gen_decl();
                    self.file.decls.push(Decl::Gen(d));
                }
                _ if self.options.imports_only => break,
                T::Const | T::Type | T::Var => {
                    let d = self.parse_gen_decl();
                    self.file.decls.push(Decl::Gen(d));
                }
                T::Func => {
                    let d = self.parse_func_decl();
                    self.file.decls.push(Decl::Func(d));
                }
                _ => {
                    self.error_here("non-declaration statement outside function body");
                    self.next();
                    while !matches!(
                        self.tok(),
                        T::Eof | T::Import | T::Const | T::Type | T::Var | T::Func
                    ) || !self.at_line_start()
                    {
                        if self.tok() == T::Eof {
                            break;
                        }
                        self.next();
                    }
                    let span = self.span_from(start);
                    self.file.decls.push(Decl::Bad(span));
                    continue;
                }
            }
            if !matches!(self.tok(), T::Semi | T::Eof) {
                self.error_expected("; after top level declaration");
                if self.p == before {
                    self.next();
                }
                while !matches!(self.tok(), T::Semi | T::Eof) && !self.at_line_start() {
                    self.next();
                }
            }
        }
    }

    fn at_line_start(&self) -> bool {
        let s = self.cur().start as usize;
        s == 0 || self.src.as_bytes().get(s - 1) == Some(&b'\n')
    }

    fn expect_semi(&mut self) {
        if !self.got(T::Semi) && !matches!(self.tok(), T::RParen | T::RBrace | T::Eof) {
            self.error_expected(";");
        }
    }

    /// //go:build and // +build lines in the comments before the package
    /// clause (and before any code).
    fn scan_build_constraints(&mut self) {
        let first = self.toks.iter().find(|t| !t.auto).map_or(0, |t| t.gidx) as usize;
        for g in &self.file.comments[..first] {
            for c in &g.list {
                if let Some(expr) = c.text.strip_prefix("//go:build") {
                    if expr.is_empty() || expr.starts_with([' ', '\t']) {
                        self.file
                            .go_build
                            .get_or_insert_with(|| expr.trim().to_string());
                    }
                } else if let Some(rest) = c.text.strip_prefix("//") {
                    if let Some(expr) = rest.trim_start().strip_prefix("+build") {
                        if expr.is_empty() || expr.starts_with([' ', '\t']) {
                            self.file.plus_build.push(expr.trim().to_string());
                        }
                    }
                }
            }
        }
    }

    pub fn parse_gen_decl(&mut self) -> GenDecl {
        let doc = self.lead_comment();
        let start = self.pos();
        let kw = Span::new(start, self.cur().end);
        let kind = match self.tok() {
            T::Import => GenKind::Import,
            T::Const => GenKind::Const,
            T::Type => GenKind::Type,
            _ => GenKind::Var,
        };
        self.next();
        let mut specs = Vec::new();
        let grouped = self.tok() == T::LParen;
        if grouped {
            self.next();
            let mut iota = 0;
            while !matches!(self.tok(), T::RParen | T::Eof) {
                if self.at_decl_boundary() || self.tok() == T::RBrace {
                    break;
                }
                let before = self.p;
                if self.tok() == T::Semi {
                    self.next();
                    continue;
                }
                let spec_doc = self.lead_comment();
                specs.push(self.parse_spec(kind, spec_doc, iota));
                iota += 1;
                if !self.got(T::Semi) && self.tok() != T::RParen {
                    self.error_expected("; or )");
                    if self.p == before {
                        self.next();
                    }
                    while !matches!(self.tok(), T::Semi | T::RParen | T::Eof | T::RBrace)
                        && !self.at_decl_boundary()
                    {
                        self.next();
                    }
                    self.got(T::Semi);
                }
            }
            if !self.got(T::RParen) {
                self.error_expected(")");
            }
        } else {
            specs.push(self.parse_spec(kind, doc, 0));
        }
        GenDecl {
            doc,
            kind,
            kw,
            grouped,
            specs,
            span: self.span_from(start),
        }
    }

    fn parse_spec(&mut self, kind: GenKind, doc: Option<CommentId>, iota: u32) -> Spec {
        let start = self.pos();
        match kind {
            GenKind::Import => {
                let name = match self.tok() {
                    T::Ident => Some(self.parse_ident()),
                    T::Period => {
                        let t = *self.cur();
                        self.next();
                        Some(Ident {
                            name: ".".to_string(),
                            span: Span::new(t.start, t.end),
                        })
                    }
                    _ => None,
                };
                let path = if self.tok() == T::Str {
                    self.parse_basic_lit()
                } else {
                    self.error_expected("import path");
                    let pos = self.pos();
                    BasicLit {
                        kind: LitKind::String,
                        raw: String::new(),
                        span: Span::new(pos, pos),
                    }
                };
                let comment = self.line_comment();
                Spec::Import(ImportSpec {
                    doc,
                    name,
                    path,
                    comment,
                    span: self.span_from(start),
                })
            }
            GenKind::Const | GenKind::Var => {
                let names = self.parse_ident_list();
                let mut ty = None;
                if !matches!(self.tok(), T::Assign | T::Semi | T::RParen | T::Eof) {
                    ty = Some(self.parse_type());
                }
                let mut values = Vec::new();
                if self.got(T::Assign) {
                    values = self.parse_expr_list();
                } else if kind == GenKind::Var && ty.is_none() {
                    self.error_expected("type");
                }
                let comment = self.line_comment();
                Spec::Value(ValueSpec {
                    doc,
                    names,
                    ty,
                    values,
                    iota,
                    comment,
                    span: self.span_from(start),
                })
            }
            GenKind::Type => self.parse_type_spec(doc),
        }
    }

    fn parse_type_spec(&mut self, doc: Option<CommentId>) -> Spec {
        let start = self.pos();
        let name = self.parse_ident();
        let mut type_params = None;
        let mut generic_alias = false;
        let ty;
        if self.tok() == T::LBrack {
            let lbrack = self.pos();
            self.next();
            if self.tok() == T::Ident {
                // [P C] type parameters, or an array length expression?
                let id = self.parse_ident();
                let mut x = self.ident_expr(id);
                if self.tok() != T::LBrack {
                    self.expr_lev += 1;
                    let lhs = self.parse_primary_rest(x);
                    x = self.parse_binary_rest(lhs, 1);
                    self.expr_lev -= 1;
                }
                let force = self.tok() == T::Comma;
                match self.extract_name(x, force) {
                    Some((pname, ptype)) if ptype.is_some() || self.tok() != T::RBrack => {
                        let first = match ptype {
                            Some(t) => Param::Named(pname, t),
                            None if self.tok() == T::Comma || self.tok() == T::RBrack => {
                                let e = self.ident_expr(pname);
                                Param::Type(e)
                            }
                            None => {
                                let t = self.parse_type_elem();
                                Param::Named(pname, t)
                            }
                        };
                        type_params =
                            Some(self.parse_param_list_rest(lbrack, T::RBrack, true, Some(first)));
                        ty = self.parse_type_after_params(&mut generic_alias);
                    }
                    _ => {
                        self.expect_closing(T::RBrack, "]");
                        let elem = self.parse_type();
                        ty = self.mk(lbrack, ExprKind::ArrayType { len: Some(x), elem });
                    }
                }
            } else if self.got(T::RBrack) {
                let elem = self.parse_type();
                ty = self.mk(lbrack, ExprKind::ArrayType { len: None, elem });
            } else {
                let len = if self.tok() == T::Ellipsis {
                    let p = self.pos();
                    self.next();
                    self.mk(p, ExprKind::Ellipsis(None))
                } else {
                    self.expr_lev += 1;
                    let l = self.parse_expr();
                    self.expr_lev -= 1;
                    l
                };
                self.expect_closing(T::RBrack, "]");
                let elem = self.parse_type();
                ty = self.mk(
                    lbrack,
                    ExprKind::ArrayType {
                        len: Some(len),
                        elem,
                    },
                );
            }
            let comment = self.line_comment();
            let alias = generic_alias;
            return self.finish_type_spec(doc, start, name, type_params, alias, ty, comment);
        }
        let alias = self.got(T::Assign);
        let ty = self.parse_type();
        let comment = self.line_comment();
        self.finish_type_spec(doc, start, name, type_params, alias, ty, comment)
    }

    /// = or the type after a type parameter list (aliases may be generic).
    fn parse_type_after_params(&mut self, alias: &mut bool) -> ExprId {
        *alias = self.got(T::Assign);
        self.parse_type()
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_type_spec(
        &mut self,
        doc: Option<CommentId>,
        start: u32,
        name: Ident,
        type_params: Option<FieldList>,
        alias: bool,
        ty: ExprId,
        comment: Option<CommentId>,
    ) -> Spec {
        Spec::Type(TypeSpec {
            doc,
            name,
            type_params,
            alias,
            ty,
            comment,
            span: self.span_from(start),
        })
    }

    /// go/parser extractName: split x into a type parameter name and an
    /// optional constraint when x can only be the start of [P C, ...].
    fn extract_name(&mut self, x: ExprId, force: bool) -> Option<(Ident, Option<ExprId>)> {
        self.extract_name_at(x, force, 0)
    }

    fn extract_name_at(
        &mut self,
        x: ExprId,
        force: bool,
        depth: u32,
    ) -> Option<(Ident, Option<ExprId>)> {
        if depth > 64 {
            return None;
        }
        match self.ekind(x).clone() {
            ExprKind::Ident(id) => Some((id, None)),
            ExprKind::Binary {
                op: BinaryOp::Mul,
                op_pos,
                x: lhs,
                y,
            } => {
                let name = match self.ekind(lhs) {
                    ExprKind::Ident(id) => id.clone(),
                    _ => return None,
                };
                if !(force || self.is_type_elem(y)) {
                    return None;
                }
                let span = Span::new(op_pos, self.espan(y).end);
                Some((name, Some(self.mk_span(span, ExprKind::Star(y)))))
            }
            ExprKind::Binary {
                op: BinaryOp::Or,
                op_pos,
                x: lhs,
                y,
            } => {
                let force = force || self.is_type_elem(y);
                let (name, Some(lhs)) = self.extract_name_at(lhs, force, depth + 1)? else {
                    return None;
                };
                let span = self.espan(lhs).to(self.espan(y));
                Some((
                    name,
                    Some(self.mk_span(
                        span,
                        ExprKind::Binary {
                            op: BinaryOp::Or,
                            op_pos,
                            x: lhs,
                            y,
                        },
                    )),
                ))
            }
            ExprKind::Call {
                fun,
                args,
                ellipsis: None,
            } if args.len() == 1 => {
                let name = match self.ekind(fun) {
                    ExprKind::Ident(id) => id.clone(),
                    _ => return None,
                };
                if !(force || self.is_type_elem(args[0])) {
                    return None;
                }
                // like go/parser, the parentheses are not kept
                Some((name, Some(args[0])))
            }
            _ => None,
        }
    }

    fn is_type_elem(&self, x: ExprId) -> bool {
        self.is_type_elem_at(x, 0)
    }

    fn is_type_elem_at(&self, x: ExprId, depth: u32) -> bool {
        if depth > 64 {
            return false;
        }
        match self.ekind(x) {
            ExprKind::ArrayType { .. }
            | ExprKind::StructType(_)
            | ExprKind::FuncType(_)
            | ExprKind::InterfaceType(_)
            | ExprKind::MapType { .. }
            | ExprKind::ChanType { .. } => true,
            ExprKind::Binary { x, y, .. } => {
                self.is_type_elem_at(*x, depth + 1) || self.is_type_elem_at(*y, depth + 1)
            }
            ExprKind::Unary {
                op: UnaryOp::Tilde, ..
            } => true,
            ExprKind::Paren(x) => self.is_type_elem_at(*x, depth + 1),
            _ => false,
        }
    }

    pub fn parse_func_decl(&mut self) -> FuncDecl {
        let doc = self.lead_comment();
        let start = self.pos();
        self.next();
        let recv = (self.tok() == T::LParen).then(|| self.parse_param_list(T::RParen, false));
        let name = self.parse_ident();
        let type_params = (self.tok() == T::LBrack).then(|| self.parse_param_list(T::RBrack, true));
        let (params, results) = self.parse_signature();
        let ty = FuncType {
            span: self.span_from(start),
            type_params,
            params,
            results,
        };
        let body = (self.tok() == T::LBrace).then(|| self.parse_body());
        FuncDecl {
            doc,
            recv,
            name,
            ty,
            body,
            span: self.span_from(start),
        }
    }
}
