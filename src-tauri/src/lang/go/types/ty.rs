//! Type representation: interned structural types plus per-object named
//! types. Identity of named types is the declaring object (plus type
//! arguments for instances); everything else is structural.

use super::ObjId;
use crate::lang::go::syntax::ChanDir;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TypeId(pub u32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Basic {
    Invalid,
    Bool,
    Int,
    Int8,
    Int16,
    Int32,
    Int64,
    Uint,
    Uint8,
    Uint16,
    Uint32,
    Uint64,
    Uintptr,
    Float32,
    Float64,
    Complex64,
    Complex128,
    String,
    UnsafePointer,
    /// byte and rune are aliases that keep their spelling for display.
    Byte,
    Rune,
    UntypedBool,
    UntypedInt,
    UntypedRune,
    UntypedFloat,
    UntypedComplex,
    UntypedString,
    UntypedNil,
}

impl Basic {
    pub fn name(self) -> &'static str {
        use Basic::*;
        match self {
            Invalid => "invalid type",
            Bool => "bool",
            Int => "int",
            Int8 => "int8",
            Int16 => "int16",
            Int32 => "int32",
            Int64 => "int64",
            Uint => "uint",
            Uint8 => "uint8",
            Uint16 => "uint16",
            Uint32 => "uint32",
            Uint64 => "uint64",
            Uintptr => "uintptr",
            Float32 => "float32",
            Float64 => "float64",
            Complex64 => "complex64",
            Complex128 => "complex128",
            String => "string",
            UnsafePointer => "unsafe.Pointer",
            Byte => "byte",
            Rune => "rune",
            UntypedBool => "untyped bool",
            UntypedInt => "untyped int",
            UntypedRune => "untyped rune",
            UntypedFloat => "untyped float",
            UntypedComplex => "untyped complex",
            UntypedString => "untyped string",
            UntypedNil => "untyped nil",
        }
    }

    /// Canonical kind for identity: byte == uint8, rune == int32.
    pub fn canonical(self) -> Basic {
        match self {
            Basic::Byte => Basic::Uint8,
            Basic::Rune => Basic::Int32,
            other => other,
        }
    }

    pub fn is_untyped(self) -> bool {
        use Basic::*;
        matches!(
            self,
            UntypedBool
                | UntypedInt
                | UntypedRune
                | UntypedFloat
                | UntypedComplex
                | UntypedString
                | UntypedNil
        )
    }

    /// Default type of an untyped constant (untyped nil stays untyped).
    pub fn default_type(self) -> Basic {
        use Basic::*;
        match self {
            UntypedBool => Bool,
            UntypedInt => Int,
            UntypedRune => Rune,
            UntypedFloat => Float64,
            UntypedComplex => Complex128,
            UntypedString => String,
            other => other,
        }
    }

    pub fn is_string(self) -> bool {
        matches!(self, Basic::String | Basic::UntypedString)
    }

    pub fn is_integer(self) -> bool {
        use Basic::*;
        matches!(
            self,
            Int | Int8
                | Int16
                | Int32
                | Int64
                | Uint
                | Uint8
                | Uint16
                | Uint32
                | Uint64
                | Uintptr
                | Byte
                | Rune
                | UntypedInt
                | UntypedRune
        )
    }

    pub fn is_numeric(self) -> bool {
        use Basic::*;
        self.is_integer()
            || matches!(
                self,
                Float32 | Float64 | Complex64 | Complex128 | UntypedFloat | UntypedComplex
            )
    }

    /// Rank for mixing untyped numeric constants (int < rune < float < complex).
    pub fn untyped_rank(self) -> u8 {
        match self {
            Basic::UntypedInt => 1,
            Basic::UntypedRune => 2,
            Basic::UntypedFloat => 3,
            Basic::UntypedComplex => 4,
            _ => 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Sig {
    pub params: Vec<TypeId>,
    /// Parameter names for display ("" when unnamed).
    pub pnames: Vec<String>,
    pub results: Vec<TypeId>,
    pub rnames: Vec<String>,
    pub variadic: bool,
    /// Type parameters of a generic function (not of a method receiver).
    pub tparams: Vec<ObjId>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Field {
    pub name: String,
    /// The declaring field object; instances keep the generic declaration.
    pub obj: ObjId,
    pub ty: TypeId,
    pub embedded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct IMethod {
    pub name: String,
    pub obj: ObjId,
    /// A Func type without receiver.
    pub ty: TypeId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Term {
    pub tilde: bool,
    pub ty: TypeId,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Default)]
pub struct Iface {
    /// Explicitly declared methods.
    pub methods: Vec<IMethod>,
    /// Embedded interfaces (named or literal).
    pub embeds: Vec<TypeId>,
    /// Union elements (each a list of terms), for constraints.
    pub unions: Vec<Vec<Term>>,
    /// The predeclared comparable constraint.
    pub comparable: bool,
    /// Spelled any (prints as any; interface{} otherwise).
    pub any: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Type {
    Basic(Basic),
    /// A defined type or an instance of a generic one.
    Named(ObjId, Vec<TypeId>),
    Pointer(TypeId),
    Slice(TypeId),
    /// Length when it could be evaluated.
    Array(Option<i64>, TypeId),
    Map(TypeId, TypeId),
    Chan(ChanDirT, TypeId),
    Func(Sig),
    Struct(Vec<Field>),
    Interface(Iface),
    /// Results of a multi-value call.
    Tuple(Vec<TypeId>),
    TypeParam(ObjId),
    /// A use of a type alias (type A = T), kept for display only:
    /// Checker::ty looks through it, so only rendering ever sees it.
    Alias(ObjId, TypeId),
}

/// Hashable copy of syntax::ChanDir.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ChanDirT {
    Both,
    Send,
    Recv,
}

impl From<ChanDir> for ChanDirT {
    fn from(d: ChanDir) -> Self {
        match d {
            ChanDir::Both => ChanDirT::Both,
            ChanDir::Send => ChanDirT::Send,
            ChanDir::Recv => ChanDirT::Recv,
        }
    }
}
