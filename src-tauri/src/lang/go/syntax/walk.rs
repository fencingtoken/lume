//! Depth-first traversal over a File in source order.

use super::ast::*;

pub trait Visitor<'f> {
    /// Called before the children of an expression; false skips them.
    fn visit_expr(&mut self, _file: &'f File, _id: ExprId) -> bool {
        true
    }
    /// Called before the children of a statement; false skips them.
    fn visit_stmt(&mut self, _file: &'f File, _id: StmtId) -> bool {
        true
    }
    /// Every identifier: declared names, field and param names, selector
    /// names, labels, import aliases and Ident expressions.
    fn visit_ident(&mut self, _ident: &'f Ident) {}
}

pub fn walk_file<'f>(file: &'f File, v: &mut impl Visitor<'f>) {
    if let Some(name) = &file.name {
        v.visit_ident(name);
    }
    for d in &file.decls {
        walk_decl(file, d, v);
    }
}

pub fn walk_decl<'f>(file: &'f File, decl: &'f Decl, v: &mut impl Visitor<'f>) {
    match decl {
        Decl::Gen(g) => walk_gen(file, g, v),
        Decl::Func(f) => {
            if let Some(recv) = &f.recv {
                walk_fields(file, recv, v);
            }
            v.visit_ident(&f.name);
            walk_func_type(file, &f.ty, v);
            if let Some(body) = &f.body {
                walk_block(file, body, v);
            }
        }
        Decl::Bad(_) => {}
    }
}

pub fn walk_gen<'f>(file: &'f File, g: &'f GenDecl, v: &mut impl Visitor<'f>) {
    for spec in &g.specs {
        match spec {
            Spec::Import(s) => {
                if let Some(n) = &s.name {
                    v.visit_ident(n);
                }
            }
            Spec::Value(s) => {
                for n in &s.names {
                    v.visit_ident(n);
                }
                if let Some(t) = s.ty {
                    walk_expr(file, t, v);
                }
                for &e in &s.values {
                    walk_expr(file, e, v);
                }
            }
            Spec::Type(s) => {
                v.visit_ident(&s.name);
                if let Some(tp) = &s.type_params {
                    walk_fields(file, tp, v);
                }
                walk_expr(file, s.ty, v);
            }
        }
    }
}

pub fn walk_fields<'f>(file: &'f File, list: &'f FieldList, v: &mut impl Visitor<'f>) {
    for f in &list.list {
        for n in &f.names {
            v.visit_ident(n);
        }
        walk_expr(file, f.ty, v);
    }
}

pub fn walk_func_type<'f>(file: &'f File, ty: &'f FuncType, v: &mut impl Visitor<'f>) {
    if let Some(tp) = &ty.type_params {
        walk_fields(file, tp, v);
    }
    walk_fields(file, &ty.params, v);
    if let Some(r) = &ty.results {
        walk_fields(file, r, v);
    }
}

pub fn walk_block<'f>(file: &'f File, block: &'f Block, v: &mut impl Visitor<'f>) {
    for &s in &block.stmts {
        walk_stmt(file, s, v);
    }
}

fn opt_expr<'f>(file: &'f File, e: Option<ExprId>, v: &mut impl Visitor<'f>) {
    if let Some(e) = e {
        walk_expr(file, e, v);
    }
}

fn opt_stmt<'f>(file: &'f File, s: Option<StmtId>, v: &mut impl Visitor<'f>) {
    if let Some(s) = s {
        walk_stmt(file, s, v);
    }
}

pub fn walk_expr<'f>(file: &'f File, id: ExprId, v: &mut impl Visitor<'f>) {
    if !v.visit_expr(file, id) {
        return;
    }
    match &file.expr(id).kind {
        ExprKind::Bad | ExprKind::BasicLit(_) => {}
        ExprKind::Ident(i) => v.visit_ident(i),
        ExprKind::CompositeLit { ty, elts, .. } => {
            opt_expr(file, *ty, v);
            for &e in elts {
                walk_expr(file, e, v);
            }
        }
        ExprKind::FuncLit { ty, body } => {
            walk_func_type(file, ty, v);
            walk_block(file, body, v);
        }
        ExprKind::Paren(x) | ExprKind::Star(x) | ExprKind::Unary { x, .. } => {
            walk_expr(file, *x, v)
        }
        ExprKind::Selector { x, sel } => {
            walk_expr(file, *x, v);
            v.visit_ident(sel);
        }
        ExprKind::Index { x, indices } => {
            walk_expr(file, *x, v);
            for &e in indices {
                walk_expr(file, e, v);
            }
        }
        ExprKind::Slice {
            x, low, high, max, ..
        } => {
            walk_expr(file, *x, v);
            opt_expr(file, *low, v);
            opt_expr(file, *high, v);
            opt_expr(file, *max, v);
        }
        ExprKind::TypeAssert { x, ty } => {
            walk_expr(file, *x, v);
            opt_expr(file, *ty, v);
        }
        ExprKind::Call { fun, args, .. } => {
            walk_expr(file, *fun, v);
            for &e in args {
                walk_expr(file, e, v);
            }
        }
        ExprKind::Binary { x, y, .. } => {
            walk_expr(file, *x, v);
            walk_expr(file, *y, v);
        }
        ExprKind::KeyValue { key, value } => {
            walk_expr(file, *key, v);
            walk_expr(file, *value, v);
        }
        ExprKind::Ellipsis(e) => opt_expr(file, *e, v),
        ExprKind::ArrayType { len, elem } => {
            opt_expr(file, *len, v);
            walk_expr(file, *elem, v);
        }
        ExprKind::StructType(fl) | ExprKind::InterfaceType(fl) => walk_fields(file, fl, v),
        ExprKind::FuncType(ft) => walk_func_type(file, ft, v),
        ExprKind::MapType { key, value } => {
            walk_expr(file, *key, v);
            walk_expr(file, *value, v);
        }
        ExprKind::ChanType { value, .. } => walk_expr(file, *value, v),
    }
}

fn walk_clauses<'f>(file: &'f File, clauses: &'f [CaseClause], v: &mut impl Visitor<'f>) {
    for c in clauses {
        for &e in &c.list {
            walk_expr(file, e, v);
        }
        for &s in &c.body {
            walk_stmt(file, s, v);
        }
    }
}

pub fn walk_stmt<'f>(file: &'f File, id: StmtId, v: &mut impl Visitor<'f>) {
    if !v.visit_stmt(file, id) {
        return;
    }
    match &file.stmt(id).kind {
        StmtKind::Bad | StmtKind::Empty => {}
        StmtKind::Decl(g) => walk_gen(file, g, v),
        StmtKind::Labeled { label, stmt } => {
            v.visit_ident(label);
            walk_stmt(file, *stmt, v);
        }
        StmtKind::Expr(e) | StmtKind::Go(e) | StmtKind::Defer(e) => walk_expr(file, *e, v),
        StmtKind::Send { chan, value } => {
            walk_expr(file, *chan, v);
            walk_expr(file, *value, v);
        }
        StmtKind::IncDec { x, .. } => walk_expr(file, *x, v),
        StmtKind::Assign { lhs, rhs, .. } => {
            for &e in lhs.iter().chain(rhs) {
                walk_expr(file, e, v);
            }
        }
        StmtKind::Return(list) => {
            for &e in list {
                walk_expr(file, e, v);
            }
        }
        StmtKind::Branch { label, .. } => {
            if let Some(l) = label {
                v.visit_ident(l);
            }
        }
        StmtKind::Block(b) => walk_block(file, b, v),
        StmtKind::If {
            init,
            cond,
            then,
            els,
        } => {
            opt_stmt(file, *init, v);
            walk_expr(file, *cond, v);
            walk_block(file, then, v);
            opt_stmt(file, *els, v);
        }
        StmtKind::Switch {
            init, tag, clauses, ..
        } => {
            opt_stmt(file, *init, v);
            opt_expr(file, *tag, v);
            walk_clauses(file, clauses, v);
        }
        StmtKind::TypeSwitch {
            init,
            bind,
            x,
            clauses,
            ..
        } => {
            opt_stmt(file, *init, v);
            if let Some(b) = bind {
                v.visit_ident(b);
            }
            walk_expr(file, *x, v);
            walk_clauses(file, clauses, v);
        }
        StmtKind::Select { clauses, .. } => {
            for c in clauses {
                opt_stmt(file, c.comm, v);
                for &s in &c.body {
                    walk_stmt(file, s, v);
                }
            }
        }
        StmtKind::For {
            init,
            cond,
            post,
            body,
        } => {
            opt_stmt(file, *init, v);
            opt_expr(file, *cond, v);
            opt_stmt(file, *post, v);
            walk_block(file, body, v);
        }
        StmtKind::Range {
            key,
            value,
            x,
            body,
            ..
        } => {
            opt_expr(file, *key, v);
            opt_expr(file, *value, v);
            walk_expr(file, *x, v);
            walk_block(file, body, v);
        }
    }
}

/// Identifier whose span contains offset (end inclusive, so a cursor right
/// after a name still finds it). When two touch, the later one wins.
pub fn ident_at(file: &File, offset: u32) -> Option<&Ident> {
    struct Find<'f> {
        offset: u32,
        best: Option<&'f Ident>,
    }
    impl<'f> Visitor<'f> for Find<'f> {
        fn visit_expr(&mut self, file: &'f File, id: ExprId) -> bool {
            file.expr(id).span.contains(self.offset)
        }
        fn visit_stmt(&mut self, file: &'f File, id: StmtId) -> bool {
            file.stmt(id).span.contains(self.offset)
        }
        fn visit_ident(&mut self, ident: &'f Ident) {
            if ident.span.contains(self.offset)
                && self.best.map_or(true, |b| ident.span.start > b.span.start)
            {
                self.best = Some(ident);
            }
        }
    }
    let mut find = Find { offset, best: None };
    walk_file(file, &mut find);
    find.best
}
