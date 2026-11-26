//! The universe scope: predeclared types, constants, nil and builtins.

use super::*;

/// Frequently used predeclared types.
#[derive(Clone, Copy, Default)]
pub struct Common {
    pub invalid: TypeId,
    pub bool_: TypeId,
    pub int: TypeId,
    pub rune: TypeId,
    pub byte: TypeId,
    pub string: TypeId,
    pub float64: TypeId,
    pub complex128: TypeId,
    pub uintptr: TypeId,
    pub untyped_bool: TypeId,
    pub untyped_int: TypeId,
    pub untyped_rune: TypeId,
    pub untyped_float: TypeId,
    pub untyped_string: TypeId,
    pub untyped_nil: TypeId,
    pub error: TypeId,
    pub any: TypeId,
    pub comparable: TypeId,
    pub empty_tuple: TypeId,
}

const BASICS: &[(&str, Basic)] = &[
    ("bool", Basic::Bool),
    ("int", Basic::Int),
    ("int8", Basic::Int8),
    ("int16", Basic::Int16),
    ("int32", Basic::Int32),
    ("int64", Basic::Int64),
    ("uint", Basic::Uint),
    ("uint8", Basic::Uint8),
    ("uint16", Basic::Uint16),
    ("uint32", Basic::Uint32),
    ("uint64", Basic::Uint64),
    ("uintptr", Basic::Uintptr),
    ("float32", Basic::Float32),
    ("float64", Basic::Float64),
    ("complex64", Basic::Complex64),
    ("complex128", Basic::Complex128),
    ("string", Basic::String),
    ("byte", Basic::Byte),
    ("rune", Basic::Rune),
];

const BUILTINS: &[(&str, Builtin)] = &[
    ("append", Builtin::Append),
    ("cap", Builtin::Cap),
    ("clear", Builtin::Clear),
    ("close", Builtin::Close),
    ("complex", Builtin::Complex),
    ("copy", Builtin::Copy),
    ("delete", Builtin::Delete),
    ("imag", Builtin::Imag),
    ("len", Builtin::Len),
    ("make", Builtin::Make),
    ("max", Builtin::Max),
    ("min", Builtin::Min),
    ("new", Builtin::New),
    ("panic", Builtin::Panic),
    ("print", Builtin::Print),
    ("println", Builtin::Println),
    ("real", Builtin::Real),
    ("recover", Builtin::Recover),
];

impl Checker {
    pub(crate) fn basic(&mut self, b: Basic) -> TypeId {
        self.intern(Type::Basic(b))
    }

    fn universe_obj(&mut self, kind: ObjKind, name: &str, ty: Option<TypeId>) -> ObjId {
        let mut o = object(kind, name, None, None, 0);
        o.ty = ty;
        o.state = 2;
        let id = self.new_obj(o);
        self.universe.insert(name.to_string(), id);
        id
    }

    pub(crate) fn init_universe(&mut self) {
        let mut c = Common {
            invalid: self.basic(Basic::Invalid),
            ..Common::default()
        };
        for &(name, b) in BASICS {
            let t = self.basic(b);
            self.universe_obj(ObjKind::TypeName, name, Some(t));
        }
        c.bool_ = self.basic(Basic::Bool);
        c.int = self.basic(Basic::Int);
        c.rune = self.basic(Basic::Rune);
        c.byte = self.basic(Basic::Byte);
        c.string = self.basic(Basic::String);
        c.float64 = self.basic(Basic::Float64);
        c.complex128 = self.basic(Basic::Complex128);
        c.uintptr = self.basic(Basic::Uintptr);
        c.untyped_bool = self.basic(Basic::UntypedBool);
        c.untyped_int = self.basic(Basic::UntypedInt);
        c.untyped_rune = self.basic(Basic::UntypedRune);
        c.untyped_float = self.basic(Basic::UntypedFloat);
        c.untyped_string = self.basic(Basic::UntypedString);
        c.untyped_nil = self.basic(Basic::UntypedNil);
        c.empty_tuple = self.intern(Type::Tuple(Vec::new()));
        c.any = self.intern(Type::Interface(Iface {
            any: true,
            ..Iface::default()
        }));
        let any = self.universe_obj(ObjKind::TypeName, "any", Some(c.any));
        self.obj_mut(any).alias = true;

        // type error interface { Error() string }
        let error = self.universe_obj(ObjKind::TypeName, "error", None);
        let err_t = self.intern(Type::Named(error, Vec::new()));
        self.obj_mut(error).ty = Some(err_t);
        let sig = self.intern(Type::Func(Sig {
            params: Vec::new(),
            pnames: Vec::new(),
            results: vec![c.string],
            rnames: vec![String::new()],
            variadic: false,
            tparams: Vec::new(),
        }));
        let mut m = object(ObjKind::Func, "Error", None, None, 0);
        m.ty = Some(sig);
        m.state = 2;
        let m = self.new_obj(m);
        let under = self.intern(Type::Interface(Iface {
            methods: vec![IMethod {
                name: "Error".into(),
                obj: m,
                ty: sig,
            }],
            ..Iface::default()
        }));
        self.named.insert(
            error,
            NamedInfo {
                underlying: Some(under),
                header_done: true,
                ..NamedInfo::default()
            },
        );
        self.iface_owner.insert(m, error);
        self.iface_methods.insert(m);
        c.error = err_t;

        let comparable = self.universe_obj(ObjKind::TypeName, "comparable", None);
        let cmp_t = self.intern(Type::Named(comparable, Vec::new()));
        self.obj_mut(comparable).ty = Some(cmp_t);
        let under = self.intern(Type::Interface(Iface {
            comparable: true,
            ..Iface::default()
        }));
        self.named.insert(
            comparable,
            NamedInfo {
                underlying: Some(under),
                header_done: true,
                ..NamedInfo::default()
            },
        );
        c.comparable = cmp_t;

        for (name, v) in [("true", true), ("false", false)] {
            let id = self.universe_obj(ObjKind::Const, name, Some(c.untyped_bool));
            self.obj_mut(id).value = Some(ConstVal::Bool(v));
        }
        self.universe_obj(ObjKind::Const, "iota", Some(c.untyped_int));
        self.universe_obj(ObjKind::Nil, "nil", Some(c.untyped_nil));
        for &(name, b) in BUILTINS {
            let id = self.universe_obj(ObjKind::Builtin, name, Some(c.invalid));
            self.obj_mut(id).builtin = Some(b);
        }
        self.u = c;
    }
}
