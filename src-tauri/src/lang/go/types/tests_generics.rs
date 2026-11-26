//! Generics: instantiation, inference, core types, generic methods.

use super::tests::ws;

const GEN: &str = r#"package p

type Stringer interface{ String() string }

type Item struct{ Name string }

func (i Item) String() string { return i.Name }

type List[T any] struct {
	head *node[T]
	Len  int
}

type node[T any] struct {
	val  T
	next *node[T]
}

func (l *List[T]) Push(v T) *List[T] { return l }
func (l *List[T]) First() T          { return l.head.val }

type Pair[K comparable, V any] struct {
	Key K
	Val V
}

func Map[S ~[]E, E, R any](s S, f func(E) R) []R { return nil }
func Keys[M ~map[K]V, K comparable, V any](m M) []K { return nil }
func OnceValue[T any](f func() T) func() T { return f }
func New[T any]() *List[T] { return &List[T]{} }
func Show[T Stringer](xs []T) string { return xs[0].String() }
func Ptr[T any](v T) *T { return &v }

type Items []Item

func use(items Items, byName map[string]Item) {
	names := Map(items, func(i Item) string { return i.Name })
	_ = names
	ks := Keys(byName)
	_ = ks
	get := OnceValue(func() Item { return Item{} })
	_ = get().Name
	l := New[Item]()
	_ = l.Push(Item{}).First().Name
	_ = l.head.next.val.Name
	p := Pair[string, Item]{Key: "a"}
	_ = p.Val.Name
	_ = Ptr(Item{}).Name
	n := Ptr(3)
	_ = n
	var li List[Item]
	_ = li.First().String()
}

func constrained[T Stringer](v T, xs []T) {
	_ = v.String()
	for _, x := range xs {
		_ = x.String()
	}
}
"#;

#[test]
fn inference_and_instantiation() {
    let mut w = ws(&[("p/g.go", GEN)]);
    assert_eq!(w.type_at("p/g.go", "|names := Map"), "[]string");
    assert_eq!(w.type_at("p/g.go", "|ks := Keys"), "[]string");
    assert_eq!(w.type_at("p/g.go", "|get := OnceValue"), "func() Item");
    assert_eq!(w.def("p/g.go", "get().|Name"), "p/g.go:Name@5");
    assert_eq!(w.type_at("p/g.go", "|l := New"), "*List[Item]");
    assert_eq!(w.def("p/g.go", "l.|Push(Item{})"), "p/g.go:Push@19");
    assert_eq!(w.def("p/g.go", "First().|Name"), "p/g.go:Name@5");
    assert_eq!(w.def("p/g.go", "next.val.|Name"), "p/g.go:Name@5");
    assert_eq!(w.def("p/g.go", "l.head.next.|val"), "p/g.go:val@15");
    assert_eq!(w.def("p/g.go", "p.Val.|Name"), "p/g.go:Name@5");
    assert_eq!(w.def("p/g.go", "{|Key: \"a\"}"), "p/g.go:Key@23");
    assert_eq!(w.def("p/g.go", "Ptr(Item{}).|Name"), "p/g.go:Name@5");
    assert_eq!(w.type_at("p/g.go", "|n := Ptr(3)"), "*int");
    assert_eq!(w.def("p/g.go", "li.First().|String()"), "p/g.go:String@7");
    assert_eq!(w.def("p/g.go", "v.|String()"), "p/g.go:String@3");
    assert_eq!(w.def("p/g.go", "x.|String()"), "p/g.go:String@3");
}

#[test]
fn instantiated_hovers() {
    let mut w = ws(&[("p/g.go", GEN)]);
    assert_eq!(
        w.hover("p/g.go", "names := |Map"),
        "func Map(s Items, f func(Item) string) []string"
    );
    assert_eq!(
        w.hover("p/g.go", "l.|Push(Item{})"),
        "func (l *List[Item]) Push(v Item) *List[Item]"
    );
    assert_eq!(
        w.hover("p/g.go", "func |Map["),
        "func Map[S ~[]E, E, R any](s S, f func(E) R) []R"
    );
    assert_eq!(w.hover("p/g.go", "p.|Val.Name"), "field Val Item");
    assert_eq!(
        w.hover("p/g.go", "func Keys[|M"),
        "type parameter M ~map[K]V"
    );
    assert_eq!(
        w.hover("p/g.go", "l := |New[Item]"),
        "func New() *List[Item]"
    );
}
