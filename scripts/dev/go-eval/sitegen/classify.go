package main

import (
	"go/ast"
	"go/token"
	"go/types"
)

func parentOf(stack []ast.Node, up int) ast.Node {
	if len(stack) > up {
		return stack[len(stack)-1-up]
	}
	return nil
}

func isCallee(stack []ast.Node, up int, fun ast.Expr) bool {
	call, ok := parentOf(stack, up).(*ast.CallExpr)
	return ok && ast.Unparen(call.Fun) == fun
}

func isSignature(t types.Type) bool {
	_, ok := t.Underlying().(*types.Signature)
	return ok
}

// ident classifies one identifier, given its ancestors (innermost last).
func (c *collector) ident(id *ast.Ident, stack []ast.Node) {
	if obj := c.info.Defs[id]; obj != nil {
		c.def(id, obj)
		return
	}
	obj := c.info.Uses[id]
	if obj == nil {
		return
	}
	if _, ok := obj.(*types.Label); ok {
		return
	}
	if sel, ok := parentOf(stack, 0).(*ast.SelectorExpr); ok && sel.Sel == id {
		c.selector(id, sel, obj, stack)
	} else {
		c.plain(id, obj, stack)
	}
	if c.referenceCandidate(obj) {
		c.add("references", id, obj, "references")
	}
}

func (c *collector) referenceCandidate(obj types.Object) bool {
	if obj.Pkg() != c.pkg.Types {
		return false
	}
	switch obj.(type) {
	case *types.PkgName, *types.Builtin, *types.Nil, *types.Label:
		return false
	}
	return !obj.Exported() || obj.Parent() != c.pkg.Types.Scope()
}

func (c *collector) selector(id *ast.Ident, sel *ast.SelectorExpr, obj types.Object, stack []ast.Node) {
	x := ast.Unparen(sel.X)
	if inst, ok := c.info.Instances[id]; ok && inst.TypeArgs.Len() > 0 {
		if _, isFunc := obj.(*types.Func); isFunc && objKind(obj) == "func" {
			c.add("generic-call", id, obj)
			return
		}
	}
	if xid, ok := x.(*ast.Ident); ok {
		if _, isPkg := c.info.Uses[xid].(*types.PkgName); isPkg {
			c.add("imported-member", id, obj)
			return
		}
	}
	selection := c.info.Selections[sel]
	if selection == nil {
		return
	}
	switch {
	case isCallResult(x):
		c.add("method-chain", id, obj)
		return
	case c.isElement(x):
		c.add("element", id, obj)
		return
	case c.isAsserted(x):
		c.add("typeswitch-binding", id, obj)
		return
	}
	promoted := len(selection.Index()) > 1
	switch selection.Kind() {
	case types.FieldVal:
		switch {
		case isSignature(obj.Type()) && isCallee(stack, 1, sel):
			c.add("func-field-call", id, obj)
		case promoted:
			c.add("field-promoted", id, obj)
		default:
			c.add("field", id, obj)
		}
	case types.MethodVal, types.MethodExpr:
		recv := selection.Recv()
		if ptr, ok := recv.(*types.Pointer); ok {
			recv = ptr.Elem()
		}
		if types.IsInterface(recv) {
			c.add("interface-method-call", id, obj)
			return
		}
		if named, ok := recv.(*types.Named); ok && named.TypeArgs().Len() > 0 {
			c.add("generic-method", id, obj)
			return
		}
		if promoted {
			c.add("method-promoted", id, obj)
			return
		}
		sig := obj.Type().(*types.Signature)
		if _, ptr := sig.Recv().Type().(*types.Pointer); ptr {
			c.add("method-pointer", id, obj)
		} else {
			c.add("method-value", id, obj)
		}
	}
}

func isCallResult(x ast.Expr) bool {
	_, ok := x.(*ast.CallExpr)
	return ok
}

func (c *collector) isElement(x ast.Expr) bool {
	switch x := x.(type) {
	case *ast.IndexExpr:
		return isContainer(c.info.TypeOf(x.X))
	case *ast.UnaryExpr:
		return x.Op == token.ARROW
	case *ast.Ident:
		return c.elements[c.info.Uses[x]]
	}
	return false
}

func (c *collector) isAsserted(x ast.Expr) bool {
	switch x := x.(type) {
	case *ast.TypeAssertExpr:
		return true
	case *ast.Ident:
		return c.asserted[c.info.Uses[x]]
	}
	return false
}

func (c *collector) plain(id *ast.Ident, obj types.Object, stack []ast.Node) {
	if obj.Parent() == types.Universe {
		c.add("builtin", id, obj)
		return
	}
	switch o := obj.(type) {
	case *types.PkgName:
		c.add("package-qualifier", id, obj)
	case *types.TypeName:
		if tv, ok := c.info.Types[id]; ok && tv.IsType() {
			c.add("type", id, obj)
		}
	case *types.Func:
		if inst, ok := c.info.Instances[id]; ok && inst.TypeArgs.Len() > 0 {
			c.add("generic-call", id, obj)
		} else {
			c.add("package-member", id, obj)
		}
	case *types.Const:
		c.add("package-member", id, obj)
	case *types.Var:
		c.plainVar(id, o, stack)
	}
}

func (c *collector) plainVar(id *ast.Ident, v *types.Var, stack []ast.Node) {
	if v.IsField() {
		if kv, ok := parentOf(stack, 0).(*ast.KeyValueExpr); ok && kv.Key == id {
			if _, ok := parentOf(stack, 1).(*ast.CompositeLit); ok {
				c.add("composite-key", id, v)
			}
		}
		return
	}
	switch {
	case v.Parent() == c.pkg.Types.Scope():
		c.add("package-member", id, v)
	case isSignature(v.Type()) && isCallee(stack, 0, id):
		c.add("closure-call", id, v)
	case c.receivers[v]:
		c.add("receiver", id, v)
	case c.params[v]:
		c.add("param", id, v)
	case c.asserted[v]:
		c.add("typeswitch-binding", id, v)
	default:
		c.add("local", id, v)
	}
}

// def records implementation queries at declarations: interface types and
// methods (expect concrete types) and concrete methods and types (expect
// the interfaces they satisfy).
func (c *collector) def(id *ast.Ident, obj types.Object) {
	switch o := obj.(type) {
	case *types.TypeName:
		if o.IsAlias() {
			return
		}
		named, ok := o.Type().(*types.Named)
		if !ok || named.TypeParams().Len() > 0 {
			return
		}
		if iface, ok := named.Underlying().(*types.Interface); ok {
			if iface.NumMethods() > 0 && !iface.IsComparable() {
				c.add("impl-interface", id, obj, "implementation")
			}
		} else if named.NumMethods() > 0 {
			c.add("impl-concrete", id, obj, "implementation")
		}
	case *types.Func:
		sig := o.Type().(*types.Signature)
		if sig.Recv() == nil {
			return
		}
		recv := sig.Recv().Type()
		if ptr, ok := recv.(*types.Pointer); ok {
			recv = ptr.Elem()
		}
		if types.IsInterface(recv) {
			c.add("impl-interface", id, obj, "implementation")
		} else if named, ok := recv.(*types.Named); ok && named.TypeParams().Len() == 0 {
			c.add("impl-concrete", id, obj, "implementation")
		}
	}
}
