package main

import (
	"go/ast"
	"go/token"
	"go/types"

	"golang.org/x/tools/go/packages"
)

// collector records candidate sites of one package by category.
type collector struct {
	pkg   *packages.Package
	info  *types.Info
	fset  *token.FileSet
	sites map[string][]site
	// Variables bound by a signature, a type switch or comma-ok assertion,
	// and a range clause or index expression over a container.
	params, receivers, asserted, elements map[types.Object]bool
}

func newCollector(pkg *packages.Package) *collector {
	c := &collector{
		pkg: pkg, info: pkg.TypesInfo, fset: pkg.Fset, sites: map[string][]site{},
		params: map[types.Object]bool{}, receivers: map[types.Object]bool{},
		asserted: map[types.Object]bool{}, elements: map[types.Object]bool{},
	}
	for _, v := range c.info.Implicits {
		if _, ok := v.(*types.Var); ok {
			c.asserted[v] = true
		}
	}
	return c
}

func (c *collector) defOf(id *ast.Ident) types.Object {
	if id == nil {
		return nil
	}
	return c.info.Defs[id]
}

func (c *collector) markFields(list *ast.FieldList, into map[types.Object]bool) {
	if list == nil {
		return
	}
	for _, f := range list.List {
		for _, n := range f.Names {
			if obj := c.defOf(n); obj != nil {
				into[obj] = true
			}
		}
	}
}

func isContainer(t types.Type) bool {
	if t == nil {
		return false
	}
	switch u := t.Underlying().(type) {
	case *types.Map, *types.Slice, *types.Array, *types.Chan:
		return true
	case *types.Pointer:
		_, ok := u.Elem().Underlying().(*types.Array)
		return ok
	}
	return false
}

// prepass marks binding kinds that the classification needs.
func (c *collector) prepass(file *ast.File) {
	ast.Inspect(file, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.FuncDecl:
			c.markFields(n.Recv, c.receivers)
			c.markFields(n.Type.Params, c.params)
			c.markFields(n.Type.Results, c.params)
		case *ast.FuncLit:
			c.markFields(n.Type.Params, c.params)
			c.markFields(n.Type.Results, c.params)
		case *ast.RangeStmt:
			if isContainer(c.info.TypeOf(n.X)) {
				for _, e := range []ast.Expr{n.Key, n.Value} {
					if id, ok := e.(*ast.Ident); ok {
						if obj := c.defOf(id); obj != nil {
							c.elements[obj] = true
						}
					}
				}
			}
		case *ast.AssignStmt:
			if len(n.Rhs) != 1 || len(n.Lhs) == 0 {
				return true
			}
			id, ok := n.Lhs[0].(*ast.Ident)
			if !ok {
				return true
			}
			obj := c.defOf(id)
			if obj == nil {
				return true
			}
			switch rhs := ast.Unparen(n.Rhs[0]).(type) {
			case *ast.TypeAssertExpr:
				c.asserted[obj] = true
			case *ast.IndexExpr:
				if isContainer(c.info.TypeOf(rhs.X)) {
					c.elements[obj] = true
				}
			case *ast.UnaryExpr:
				if rhs.Op == token.ARROW {
					c.elements[obj] = true
				}
			}
		}
		return true
	})
}

func (c *collector) file(file *ast.File) {
	c.prepass(file)
	var stack []ast.Node
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		if id, ok := n.(*ast.Ident); ok && id.Name != "_" {
			c.ident(id, stack)
		}
		stack = append(stack, n)
		return true
	})
}

func (c *collector) add(cat string, id *ast.Ident, obj types.Object, queries ...string) {
	at := c.fset.Position(id.Pos())
	if len(queries) == 0 {
		queries = []string{"definition"}
	}
	key := cat + "|" + objKind(obj) + "|" + obj.Name()
	if p := position(c.fset, obj.Pos()); p != nil {
		key = cat + "|" + p.File + ":" + itoa(p.Line) + ":" + itoa(p.Col)
	}
	c.sites[cat] = append(c.sites[cat], site{
		Category: cat, Queries: queries, File: at.Filename, Line: at.Line, Col: at.Column,
		Offset: at.Offset, Name: id.Name, ObjKind: objKind(obj),
		Object: types.ObjectString(obj, types.RelativeTo(c.pkg.Types)),
		Def:    position(c.fset, obj.Pos()), objKey: key,
	})
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
