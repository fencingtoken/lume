import { ensureSyntaxTree, language as languageFacet, LanguageDescription, type syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { EditorState } from "@codemirror/state";
import type { CodeSymbol, CodeSymbolKind } from "./types";
import { capDetail, extOf, symbolCollector } from "./shared";

// Rust and C/C++ outline from Lezer syntax trees
//
// The line-based regexes in generic.ts miss multi-line signatures, attach
// methods by indentation and cannot tell an impl block from a struct. The
// viewer already ships @lezer/rust and @lezer/cpp through
// @codemirror/language-data (lazy chunks shared with the editor), so the
// outline walks the same trees instead of adding a parser. The parser is
// reached through LanguageDescription.load() rather than a direct import:
// the packages stay transitive dependencies and out of the main chunk.
//
// Only declaration containers are walked (file, mod / namespace bodies,
// impl / trait / class bodies); function bodies are skipped, so locals never
// become symbols.

type Tree = ReturnType<typeof syntaxTree>;
type SyntaxNode = Tree["topNode"];

type Lang = "rust" | "cpp";

const RUST_EXTS = new Set(["rs"]);
// The extensions generic.ts treats as C/C++; language-data maps all of them to lang-cpp.
const CPP_EXTS = new Set(["c", "h", "cc", "cpp", "cxx", "hpp", "hh"]);

/**
 * Above this size a fresh parse would block the main thread for well over
 * 100 ms, so only an editor tree that is already complete is used.
 */
const MAX_FRESH_PARSE = 256 * 1024;
/** Budget for finishing the open editor's own parse (work it keeps afterwards). */
const EDITOR_PARSE_BUDGET_MS = 200;

function langOf(path: string): Lang | null {
  const ext = extOf(path);
  if (RUST_EXTS.has(ext)) return "rust";
  if (CPP_EXTS.has(ext)) return "cpp";
  return null;
}

export function isLezerOutlinePath(path: string): boolean {
  return langOf(path) !== null;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

type Add = (name: string, offset: number, kind: CodeSymbolKind, depth: number, detail?: string) => void;

// Rust

const RUST_SIMPLE: Record<string, CodeSymbolKind> = {
  StructItem: "struct",
  UnionItem: "struct",
  EnumItem: "enum",
  TraitItem: "interface",
  TypeItem: "type",
  AssociatedType: "type",
  ConstItem: "constant",
  StaticItem: "constant",
  ModItem: "module",
};

const RUST_NAME = new Set(["BoundIdentifier", "TypeIdentifier", "Identifier"]);

/** Children of impl headers that are not the trait or the self type. */
const RUST_IMPL_SKIP = new Set(["impl", "unsafe", "for", "!", "TypeParamList", "WhereClause", "DeclarationList", ";"]);

function rustName(node: SyntaxNode): SyntaxNode | null {
  for (const child of children(node)) if (RUST_NAME.has(child.name)) return child;
  return null;
}

function walkRust(text: string, container: SyntaxNode, depth: number, inType: boolean, add: Add): void {
  const slice = (n: SyntaxNode) => text.slice(n.from, n.to);
  for (const node of children(container)) {
    const body = node.getChild("DeclarationList");
    switch (node.name) {
      case "FunctionItem": {
        const name = rustName(node);
        if (name) add(slice(name), name.from, inType ? "method" : "function", depth);
        break;
      }
      case "MacroDefinition":
      case "DeclarativeMacroItem": {
        const name = rustName(node);
        if (name) add(slice(name), name.from, "function", depth, "macro");
        break;
      }
      case "ImplItem": {
        const parts = children(node).filter((child) => !RUST_IMPL_SKIP.has(child.name));
        const hasFor = node.getChild("for") !== null;
        const self = hasFor ? parts[1] : parts[0];
        if (self) {
          const trait = hasFor && parts[0] ? " " + collapse(slice(parts[0])) : "";
          add(capDetail(collapse(slice(self))), self.from, "type", depth, capDetail("impl" + trait));
        }
        if (body) walkRust(text, body, self ? depth + 1 : depth, true, add);
        break;
      }
      case "TraitItem": {
        const name = rustName(node);
        if (name) add(slice(name), name.from, "interface", depth);
        if (body) walkRust(text, body, name ? depth + 1 : depth, true, add);
        break;
      }
      case "ModItem": {
        const name = rustName(node);
        if (name) add(slice(name), name.from, "module", depth);
        if (body) walkRust(text, body, name ? depth + 1 : depth, false, add);
        break;
      }
      case "AttributeItem":
        // #[derive(...)] pub struct S wraps the item it annotates.
        walkRust(text, node, depth, inType, add);
        break;
      case "ForeignModItem":
        // extern "C" { ... } is not a symbol; its functions are.
        if (body) walkRust(text, body, depth, false, add);
        break;
      default: {
        const kind = RUST_SIMPLE[node.name];
        if (!kind) break;
        const name = rustName(node);
        if (name) add(slice(name), name.from, kind, depth);
      }
    }
  }
}

// C / C++

const CPP_RECORD: Record<string, CodeSymbolKind> = {
  ClassSpecifier: "class",
  StructSpecifier: "struct",
  UnionSpecifier: "struct",
  EnumSpecifier: "enum",
};

/** Declarators that wrap the one carrying the name (int *f(), int &r, int (*p)[3]). */
const CPP_WRAPPERS = new Set([
  "PointerDeclarator",
  "ReferenceDeclarator",
  "ParenthesizedDeclarator",
  "ArrayDeclarator",
  "InitDeclarator",
]);

const CPP_FUNC_NAME = new Set([
  "Identifier",
  "FieldIdentifier",
  "DestructorName",
  "OperatorName",
  "ScopedIdentifier",
  "ScopedFieldIdentifier",
  "TemplateFunction",
  "TemplateMethod",
]);

function findFunctionDeclarator(node: SyntaxNode): SyntaxNode | null {
  for (const child of children(node)) {
    if (child.name === "FunctionDeclarator") return child;
    if (CPP_WRAPPERS.has(child.name)) {
      const inner = findFunctionDeclarator(child);
      if (inner) return inner;
    }
  }
  return null;
}

/** Name node and qualifier text of a declarator name (Box<T>::get gives get and Box<T>). */
function cppFunctionName(text: string, declarator: SyntaxNode): { node: SyntaxNode; qualifier?: string } | null {
  const name = children(declarator).find((child) => CPP_FUNC_NAME.has(child.name));
  if (!name) return null;
  if (name.name !== "ScopedIdentifier" && name.name !== "ScopedFieldIdentifier") {
    if (name.name === "TemplateFunction" || name.name === "TemplateMethod") {
      const base = name.firstChild;
      return base ? { node: base } : null;
    }
    return { node: name };
  }
  const parts = children(name);
  const last = parts[parts.length - 1];
  if (!last) return null;
  const qualifier = collapse(text.slice(name.from, last.from)).replace(/\s*::\s*$/, "");
  return { node: last, qualifier: qualifier || undefined };
}

function walkCpp(text: string, container: SyntaxNode, depth: number, inClass: boolean, add: Add): void {
  const slice = (n: SyntaxNode) => text.slice(n.from, n.to);
  const addFunction = (holder: SyntaxNode) => {
    const declarator = findFunctionDeclarator(holder);
    if (!declarator) return false;
    const named = cppFunctionName(text, declarator);
    if (!named) return false;
    const kind: CodeSymbolKind = inClass || named.qualifier ? "method" : "function";
    add(collapse(slice(named.node)), named.node.from, kind, depth, named.qualifier ? capDetail(named.qualifier) : undefined);
    return true;
  };
  const addRecord = (node: SyntaxNode) => {
    const kind = CPP_RECORD[node.name];
    const body = node.getChild("FieldDeclarationList") ?? node.getChild("EnumeratorList");
    // A forward declaration (class Foo;) has no body and is not listed.
    if (!kind || !body) return false;
    const name = node.getChild("TypeIdentifier") ?? node.getChild("ScopedTypeIdentifier") ?? node.getChild("TemplateType");
    if (name) add(collapse(slice(name)), name.from, kind, depth);
    if (kind !== "enum") walkCpp(text, body, name ? depth + 1 : depth, true, add);
    return true;
  };
  for (const node of children(container)) {
    switch (node.name) {
      case "NamespaceDefinition": {
        const name = node.getChild("Identifier") ?? node.getChild("NamespaceIdentifier") ?? node.getChild("ScopedNamespaceIdentifier");
        const body = node.getChild("CompoundStatement") ?? node.getChild("DeclarationList");
        if (name) add(collapse(slice(name)), name.from, "module", depth);
        if (body) walkCpp(text, body, name ? depth + 1 : depth, false, add);
        break;
      }
      case "TemplateDeclaration":
      case "LinkageSpecification":
      case "ExportDeclaration":
        // Transparent wrappers: template <...> X, extern "C" { ... }, export X.
        walkCpp(text, node.getChild("CompoundStatement") ?? node.getChild("DeclarationList") ?? node, depth, inClass, add);
        break;
      case "ClassSpecifier":
      case "StructSpecifier":
      case "UnionSpecifier":
      case "EnumSpecifier":
        addRecord(node);
        break;
      case "FunctionDefinition":
        addFunction(node);
        break;
      case "Declaration":
      case "FieldDeclaration": {
        // struct S { ... } s; declares the record; int f(int); declares a function.
        let found = false;
        for (const child of children(node)) if (CPP_RECORD[child.name]) found = addRecord(child) || found;
        if (!found) addFunction(node);
        const cast = node.getChild("OperatorCast");
        if (cast) add(collapse(slice(cast).replace(/\(.*$/s, "")), cast.from, "method", depth);
        break;
      }
      case "TypeDefinition": {
        for (const child of children(node)) if (CPP_RECORD[child.name]) addRecord(child);
        const direct = children(node).filter((child) => child.name === "TypeIdentifier");
        let name = direct[direct.length - 1] ?? null;
        if (!name) {
          // typedef void (*callback)(int): the name sits inside the declarator.
          for (const child of children(node)) {
            if (child.name.endsWith("Declarator")) {
              const inner = findTypeName(child);
              if (inner) name = inner;
            }
          }
        }
        if (name) add(slice(name), name.from, "type", depth);
        break;
      }
      case "AliasDeclaration": {
        const name = node.getChild("TypeIdentifier");
        if (name) add(slice(name), name.from, "type", depth);
        break;
      }
    }
  }
}

function findTypeName(node: SyntaxNode): SyntaxNode | null {
  for (const child of children(node)) {
    if (child.name === "TypeIdentifier") return child;
    if (child.name.endsWith("Declarator")) {
      const inner = findTypeName(child);
      if (inner) return inner;
    }
  }
  return null;
}

/** Outline symbols of a parsed Rust or C/C++ document. */
export function lezerSymbolsFromTree(lang: Lang, tree: Tree, text: string): CodeSymbol[] {
  const { symbols, add } = symbolCollector(text);
  if (lang === "rust") walkRust(text, tree.topNode, 0, false, add);
  else walkCpp(text, tree.topNode, 0, false, add);
  return symbols;
}

/**
 * Outline of a Rust or C/C++ document from a Lezer tree, or null when the
 * path is not one of those languages, the language package fails to load or
 * the file is too large to parse on the main thread (the caller keeps the
 * regex outline). The open editor's tree is reused when it holds the same
 * text, so its parse work is not repeated.
 */
export async function lezerCodeSymbols(path: string, text: string, state?: EditorState | null): Promise<CodeSymbol[] | null> {
  const lang = langOf(path);
  if (!lang) return null;
  const filename = path.replace(/\\/g, "/").split("/").pop() ?? path;
  const description = LanguageDescription.matchFilename(languages, filename);
  if (!description) return null;
  let support;
  try {
    support = description.support ?? (await description.load());
  } catch {
    return null;
  }
  let tree: Tree | null = null;
  if (state && state.doc.length === text.length && state.facet(languageFacet) === support.language && state.doc.toString() === text) {
    const budget = text.length > MAX_FRESH_PARSE ? 1 : EDITOR_PARSE_BUDGET_MS;
    tree = ensureSyntaxTree(state, state.doc.length, budget);
  }
  if (!tree) {
    if (text.length > MAX_FRESH_PARSE) return null;
    tree = support.language.parser.parse(text);
  }
  return lezerSymbolsFromTree(lang, tree, text);
}
