// Offline ground-truth generator for Lume's Java navigation benchmark.
//
// Runs only on a developer machine with a JDK (never in the app or tests):
//
//   ~/.cache/lume-dev/jdk-21/Contents/Home/bin/java scripts/dev/java-eval/TruthGen.java
//
// Parses and attributes the corpora under tests/java-eval/private with the
// JDK compiler API (JavacTask, -proc:none, no classpath), resolves every
// identifier and member select to its declaration with com.sun.source.util.Trees,
// samples sites per category and writes tests/java-eval/cases.json and
// tests/java-eval/holdout.json (disjoint). Missing third-party libraries only
// produce compile errors; sites that do not resolve are skipped. Sites whose
// declaration is in the JDK itself are kept, flagged "external".
//
// Options: --repo DIR (default .), --per N (30), --seed N (7),
// --external-per N (10), --out DIR (tests/java-eval), then source roots
// relative to the repo (default: the corpora listed in DEFAULT_ROOTS).

import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.*;
import javax.tools.*;

public class TruthGen {
  static final List<String> DEFAULT_ROOTS = List.of(
      "tests/java-eval/private/jsoup/src/main/java",
      "tests/java-eval/private/jsoup/src/test/java",
      "tests/java-eval/private/gson/gson/src/main/java",
      "tests/java-eval/private/gson/gson/src/test/java");

  record Pos(String file, int line, int col) {}

  record Site(String cat, String file, int line, int col, int offset, String name, String kind,
      Pos truth, String symbol) {}

  static Path repo;
  static Trees trees;
  static SourcePositions sp;
  static Elements elems;
  static Types types;
  static final Map<CompilationUnitTree, String> srcCache = new IdentityHashMap<>();

  public static void main(String[] a) throws Exception {
    repo = Paths.get(".").toAbsolutePath().normalize();
    int per = 30, extPer = 10;
    long seed = 7;
    String out = "tests/java-eval";
    List<String> roots = new ArrayList<>();
    for (int i = 0; i < a.length; i++) {
      switch (a[i]) {
        case "--repo" -> repo = Paths.get(a[++i]).toAbsolutePath().normalize();
        case "--per" -> per = Integer.parseInt(a[++i]);
        case "--seed" -> seed = Long.parseLong(a[++i]);
        case "--external-per" -> extPer = Integer.parseInt(a[++i]);
        case "--out" -> out = a[++i];
        default -> roots.add(a[i]);
      }
    }
    if (roots.isEmpty()) roots = DEFAULT_ROOTS;
    List<Path> files = new ArrayList<>();
    for (String r : roots) {
      try (var s = Files.walk(repo.resolve(r))) {
        s.filter(p -> p.toString().endsWith(".java")
                && !p.getFileName().toString().equals("module-info.java"))
            .sorted()
            .forEach(files::add);
      }
    }
    JavaCompiler jc = ToolProvider.getSystemJavaCompiler();
    var fm = jc.getStandardFileManager(null, null, StandardCharsets.UTF_8);
    int[] errors = {0};
    DiagnosticListener<JavaFileObject> dl = d -> {
      if (d.getKind() == Diagnostic.Kind.ERROR) errors[0]++;
    };
    // should-stop.ifError=FLOW keeps attributing every class after the first
    // missing-dependency error, the way IDE front ends drive javac.
    List<String> opts = List.of("-proc:none", "-XDshould-stop.ifError=FLOW",
        "-XDshould-stop.ifNoError=FLOW", "-Xlint:none", "-nowarn", "-encoding", "UTF-8");
    JavacTask task = (JavacTask) jc.getTask(null, fm, dl, opts, null,
        fm.getJavaFileObjectsFromPaths(files));
    long t0 = System.nanoTime();
    List<CompilationUnitTree> units = new ArrayList<>();
    task.parse().forEach(units::add);
    task.analyze();
    trees = Trees.instance(task);
    sp = trees.getSourcePositions();
    elems = task.getElements();
    types = task.getTypes();
    List<Site> sites = new ArrayList<>();
    for (CompilationUnitTree u : units) new Scan(u, sites).scan(u, null);
    System.err.printf("%d files, %d javac errors (missing libraries), %d resolved sites, %.1fs%n",
        files.size(), errors[0], sites.size(), (System.nanoTime() - t0) / 1e9);
    Map<String, List<Site>> byCat = new TreeMap<>();
    for (Site s : sites) byCat.computeIfAbsent(s.cat + (s.symbol != null ? " (external)" : ""),
        k -> new ArrayList<>()).add(s);
    List<Site> tune = new ArrayList<>(), hold = new ArrayList<>();
    for (var e : byCat.entrySet()) {
      int n = e.getKey().endsWith("(external)") ? extPer : per;
      List<Site> pick = sample(e.getValue(), 2 * n, new Random(seed * 31 + e.getKey().hashCode()));
      int half = pick.size() >= 2 * n ? n : (pick.size() + 1) / 2;
      tune.addAll(pick.subList(0, half));
      hold.addAll(pick.subList(half, pick.size()));
      System.err.printf("  %-34s %6d sites -> %d + %d%n", e.getKey(), e.getValue().size(), half,
          pick.size() - half);
    }
    String jdk = System.getProperty("java.vendor") + " " + System.getProperty("java.version");
    write(repo.resolve(out).resolve("cases.json"), tune, jdk, seed, roots);
    write(repo.resolve(out).resolve("holdout.json"), hold, jdk, seed, roots);
  }

  /**
   * Seeded shuffle, at most 3 sites per file so one big file cannot dominate;
   * small categories are topped up from the remaining sites.
   */
  static List<Site> sample(List<Site> all, int n, Random rnd) {
    List<Site> l = new ArrayList<>(all);
    Collections.shuffle(l, rnd);
    Map<String, Integer> perFile = new HashMap<>();
    List<Site> out = new ArrayList<>(), rest = new ArrayList<>();
    for (Site s : l) {
      if (perFile.merge(s.file, 1, Integer::sum) <= 3) out.add(s);
      else rest.add(s);
    }
    out.addAll(rest);
    return out.subList(0, Math.min(n, out.size()));
  }

  static String src(CompilationUnitTree cu) {
    return srcCache.computeIfAbsent(cu, c -> {
      try {
        return c.getSourceFile().getCharContent(true).toString();
      } catch (java.io.IOException e) {
        throw new java.io.UncheckedIOException(e);
      }
    });
  }

  static String relPath(CompilationUnitTree cu) {
    return repo.relativize(Paths.get(cu.getSourceFile().toUri())).toString().replace('\\', '/');
  }

  static Pos pos(CompilationUnitTree cu, int off) {
    LineMap lm = cu.getLineMap();
    int line = (int) lm.getLineNumber(off);
    // 1-based UTF-16 column; LineMap.getColumnNumber would expand tabs.
    return new Pos(relPath(cu), line, off - (int) lm.getStartPosition(line) + 1);
  }

  static boolean identChar(char c) {
    return Character.isJavaIdentifierPart(c);
  }

  /** First whole-word occurrence of name at or after from, or -1. */
  static int findIdent(String s, String name, int from) {
    for (int i = s.indexOf(name, Math.max(0, from)); i >= 0; i = s.indexOf(name, i + 1)) {
      boolean l = i == 0 || !identChar(s.charAt(i - 1));
      int e = i + name.length();
      if (l && (e >= s.length() || !identChar(s.charAt(e)))) return i;
    }
    return -1;
  }

  static long end(CompilationUnitTree cu, Tree t) {
    return t == null ? -1 : sp.getEndPosition(cu, t);
  }

  /** Where e's name is written in its declaration, or null if e is not in the corpus. */
  static Pos declPos(Element e) {
    TreePath p = trees.getPath(e);
    Element owner = e.getEnclosingElement();
    if (p == null && e.getKind() == ElementKind.RECORD_COMPONENT) {
      for (Element f : owner.getEnclosedElements()) {
        if (f.getKind() == ElementKind.FIELD && f.getSimpleName().equals(e.getSimpleName())) {
          p = trees.getPath(f);
        }
      }
    }
    if (e.getKind() == ElementKind.METHOD && owner.getKind() == ElementKind.RECORD
        && elems.getOrigin(e) != Elements.Origin.EXPLICIT) {
      // Implicit accessor: the component in the record header.
      for (RecordComponentElement rc : ((TypeElement) owner).getRecordComponents()) {
        if (rc.getSimpleName().equals(e.getSimpleName())) return declPos(rc);
      }
    }
    if (e.getKind() == ElementKind.CONSTRUCTOR && elems.getOrigin(e) != Elements.Origin.EXPLICIT) {
      return declPos(owner); // default or canonical constructor: the class name
    }
    if (p == null) return null;
    CompilationUnitTree cu = p.getCompilationUnit();
    Tree t = p.getLeaf();
    String s = src(cu);
    long start = sp.getStartPosition(cu, t);
    if (start < 0) return null;
    String name = e.getSimpleName().toString();
    long from = start;
    if (t instanceof ClassTree c) {
      from = Math.max(from, end(cu, c.getModifiers()));
    } else if (t instanceof MethodTree m) {
      if (e.getKind() == ElementKind.CONSTRUCTOR) name = owner.getSimpleName().toString();
      from = Math.max(from, end(cu, m.getModifiers()));
      for (Tree tp : m.getTypeParameters()) from = Math.max(from, end(cu, tp));
      if (m.getReturnType() != null) from = Math.max(from, end(cu, m.getReturnType()));
    } else if (t instanceof VariableTree v && e.getKind() != ElementKind.ENUM_CONSTANT) {
      from = Math.max(from, end(cu, v.getModifiers()));
      long te = end(cu, v.getType());
      if (te > from && te <= start + s.length()) from = te;
    }
    int i = findIdent(s, name, (int) from);
    if (i < 0) i = findIdent(s, name, (int) start);
    if (i < 0) return null;
    return pos(cu, i);
  }

  static boolean isJdk(Element e) {
    ModuleElement m = elems.getModuleOf(e);
    if (m == null || m.isUnnamed()) return false;
    String n = m.getQualifiedName().toString();
    return n.startsWith("java.") || n.startsWith("jdk.");
  }

  static String symbol(Element e) {
    if (e instanceof TypeElement te) return te.getQualifiedName().toString();
    Element o = e.getEnclosingElement();
    String base = o instanceof TypeElement te ? te.getQualifiedName().toString() : o.toString();
    return base + "#" + (e.getKind() == ElementKind.CONSTRUCTOR ? "<init>" : e.getSimpleName())
        + (e instanceof ExecutableElement x ? "/" + x.getParameters().size() : "");
  }

  static TypeElement ownerType(Element e) {
    for (Element o = e.getEnclosingElement(); o != null; o = o.getEnclosingElement()) {
      if (o instanceof TypeElement te) return te;
    }
    return null;
  }

  static boolean isType(ElementKind k) {
    return k.isClass() || k.isInterface();
  }

  static final class Scan extends TreePathScanner<Void, Void> {
    final CompilationUnitTree cu;
    final List<Site> out;
    final String s, file;
    final Set<Integer> seen = new HashSet<>();
    final Set<String> single = new HashSet<>(), wild = new HashSet<>(), statics = new HashSet<>();
    final String pkg;

    Scan(CompilationUnitTree cu, List<Site> out) {
      this.cu = cu;
      this.out = out;
      this.s = src(cu);
      this.file = relPath(cu);
      this.pkg = cu.getPackageName() == null ? "" : cu.getPackageName().toString();
      for (ImportTree it : cu.getImports()) {
        String q = it.getQualifiedIdentifier().toString();
        if (it.isStatic()) statics.add(q);
        else if (q.endsWith(".*")) wild.add(q.substring(0, q.length() - 2));
        else single.add(q);
      }
    }

    @Override
    public Void visitImport(ImportTree t, Void v) {
      return null;
    }

    @Override
    public Void visitPackage(PackageTree t, Void v) {
      return null;
    }

    @Override
    public Void visitNewClass(NewClassTree t, Void v) {
      Tree id = t.getIdentifier();
      if (id instanceof AnnotatedTypeTree at) id = at.getUnderlyingType();
      if (id instanceof ParameterizedTypeTree pt) id = pt.getType();
      String name = id instanceof IdentifierTree it ? it.getName().toString()
          : id instanceof MemberSelectTree ms ? ms.getIdentifier().toString() : null;
      Element ctor = trees.getElement(getCurrentPath());
      if (name != null && t.getClassBody() == null && ctor != null
          && ctor.getKind() == ElementKind.CONSTRUCTOR) {
        int off = (int) (id instanceof IdentifierTree ? sp.getStartPosition(cu, id)
            : end(cu, id) - name.length());
        if (s.startsWith(name, off) && seen.add(off)) emit("constructor", ctor, off, name);
      }
      return super.visitNewClass(t, v);
    }

    @Override
    public Void visitIdentifier(IdentifierTree t, Void v) {
      String name = t.getName().toString();
      if (!name.equals("this") && !name.equals("super")) {
        site(t, (int) sp.getStartPosition(cu, t), name, null);
      }
      return super.visitIdentifier(t, v);
    }

    @Override
    public Void visitMemberSelect(MemberSelectTree t, Void v) {
      String name = t.getIdentifier().toString();
      if (!name.equals("this") && !name.equals("super") && !name.equals("class")) {
        site(t, (int) (end(cu, t) - name.length()), name, t.getExpression());
      }
      return super.visitMemberSelect(t, v);
    }

    void emit(String cat, Element e, int off, String name) {
      Pos truth = declPos(e);
      String sym = null;
      if (truth == null) {
        if (!isJdk(e)) return; // unresolved library symbol
        sym = symbol(e);
      }
      Pos here = pos(cu, off);
      out.add(new Site(cat, file, here.line(), here.col(), off, name,
          e.getKind().toString().toLowerCase(Locale.ROOT), truth, sym));
    }

    void site(Tree leaf, int off, String name, ExpressionTree recv) {
      if (off < 0 || !s.startsWith(name, off) || !seen.add(off)) return;
      Element e = trees.getElement(getCurrentPath());
      if (e == null) return;
      ElementKind k = e.getKind();
      if (k == ElementKind.PACKAGE || k == ElementKind.MODULE || k == ElementKind.OTHER
          || k == ElementKind.TYPE_PARAMETER || k == ElementKind.CONSTRUCTOR) return;
      TypeMirror tm = e.asType();
      if (tm == null || tm.getKind() == TypeKind.ERROR) return;
      if (!e.getSimpleName().contentEquals(name)) return;
      String cat = classify(e, leaf, recv);
      if (cat != null) emit(cat, e, off, name);
    }

    TypeElement enclosingClass() {
      for (TreePath p = getCurrentPath(); p != null; p = p.getParentPath()) {
        if (p.getLeaf() instanceof ClassTree) return (TypeElement) trees.getElement(p);
      }
      return null;
    }

    boolean lexicallyInside(TypeElement owner) {
      for (Element c = enclosingClass(); c != null; c = c.getEnclosingElement()) {
        if (c.equals(owner)) return true;
      }
      return false;
    }

    /** The class whose members an unqualified or this-qualified name searches. */
    TypeElement receiverType(ExpressionTree recv) {
      if (recv == null || recv instanceof IdentifierTree id && id.getName().contentEquals("this")) {
        return enclosingClass();
      }
      TypeMirror t = trees.getTypeMirror(new TreePath(getCurrentPath(), recv));
      if (t instanceof DeclaredType dt) return (TypeElement) dt.asElement();
      return null;
    }

    boolean inherited(Element e, ExpressionTree recv) {
      TypeElement owner = ownerType(e);
      if (owner == null || e.getModifiers().contains(Modifier.STATIC) && recv == null) return false;
      if (recv == null) {
        for (Element c = enclosingClass(); c != null; c = c.getEnclosingElement()) {
          if (c.equals(owner)) return false;
          if (c instanceof TypeElement te && types.isSubtype(types.erasure(te.asType()),
              types.erasure(owner.asType()))) return true;
        }
        return false;
      }
      TypeElement rt = receiverType(recv);
      return rt != null && !rt.equals(owner)
          && types.isSubtype(types.erasure(rt.asType()), types.erasure(owner.asType()));
    }

    boolean staticImported(TypeElement owner, String name) {
      if (owner == null) return false;
      String q = owner.getQualifiedName().toString();
      return statics.contains(q + "." + name) || statics.contains(q + ".*");
    }

    /** Two or more same-named methods in the declaring type, told apart by argument count. */
    static boolean overloadByArity(ExecutableElement m, TypeElement owner) {
      if (owner == null || m.isVarArgs()) return false;
      int same = 0;
      for (Element o : owner.getEnclosedElements()) {
        if (o.getKind() != ElementKind.METHOD || !o.getSimpleName().equals(m.getSimpleName())) continue;
        ExecutableElement x = (ExecutableElement) o;
        if (x.isVarArgs()) return false;
        if (!x.equals(m) && x.getParameters().size() == m.getParameters().size()) return false;
        same++;
      }
      return same >= 2;
    }

    /** Receiver is a type name or a variable declared with an explicit type (not var, not an implicit lambda parameter). */
    boolean explicitlyTyped(ExpressionTree recv) {
      while (recv instanceof ParenthesizedTree p) recv = p.getExpression();
      if (!(recv instanceof IdentifierTree || recv instanceof MemberSelectTree)) return false;
      Element re = trees.getElement(new TreePath(getCurrentPath(), recv));
      if (re == null) return false;
      if (isType(re.getKind())) return true;
      if (!(re instanceof VariableElement)) return false;
      TreePath dp = trees.getPath(re);
      if (dp == null) return true; // a JDK field such as System.out
      if (!(dp.getLeaf() instanceof VariableTree vt) || vt.getType() == null) return false;
      CompilationUnitTree dcu = dp.getCompilationUnit();
      long ts = sp.getStartPosition(dcu, vt.getType());
      if (ts < 0) return false;
      String ds = src(dcu);
      return !(ds.startsWith("var", (int) ts) && !identChar(ds.charAt((int) ts + 3)));
    }

    String classify(Element e, Tree leaf, ExpressionTree recv) {
      ElementKind k = e.getKind();
      TypeElement owner = ownerType(e);
      String name = e.getSimpleName().toString();
      Tree parent = getCurrentPath().getParentPath().getLeaf();
      boolean call = parent instanceof MethodInvocationTree mi && mi.getMethodSelect() == leaf;
      boolean isStatic = e.getModifiers().contains(Modifier.STATIC);
      if (k == ElementKind.RECORD || k == ElementKind.RECORD_COMPONENT) return "record";
      if (owner != null && owner.getKind() == ElementKind.RECORD && !isStatic
          && (k == ElementKind.FIELD || k == ElementKind.METHOD)
          && owner.getRecordComponents().stream().anyMatch(rc -> rc.getSimpleName().equals(e.getSimpleName()))) {
        return "record";
      }
      if (k == ElementKind.ENUM_CONSTANT) return "enum-constant";
      if (k == ElementKind.ANNOTATION_TYPE
          || owner != null && owner.getKind() == ElementKind.ANNOTATION_TYPE) return "annotation";
      if (k == ElementKind.METHOD) {
        if (!call) return null;
        ExecutableElement m = (ExecutableElement) e;
        if (recv instanceof IdentifierTree id && id.getName().contentEquals("super")) return "member-super";
        if (!m.getTypeParameters().isEmpty()) return "generic-method";
        if (overloadByArity(m, owner)) return "overload";
        if (recv == null && isStatic && !lexicallyInside(owner) && staticImported(owner, name)) {
          return "static-import";
        }
        if (inherited(e, recv)) return "inherited-member";
        if (recv == null) return "member-unqualified";
        if (recv instanceof IdentifierTree id && id.getName().contentEquals("this")) return "member-this";
        if (recv instanceof MethodInvocationTree) return "member-chain";
        return explicitlyTyped(recv) ? "member-typed" : null;
      }
      if (k == ElementKind.FIELD) {
        if (recv == null && isStatic && !lexicallyInside(owner) && staticImported(owner, name)) {
          return "static-import";
        }
        if (inherited(e, recv)) return "inherited-member";
        return "field";
      }
      if (k == ElementKind.LOCAL_VARIABLE || k == ElementKind.RESOURCE_VARIABLE
          || k == ElementKind.EXCEPTION_PARAMETER || k == ElementKind.BINDING_VARIABLE) return "local";
      if (k == ElementKind.PARAMETER) return "param";
      if (isType(k)) {
        TypeElement te = (TypeElement) e;
        if (te.getNestingKind() == NestingKind.MEMBER) return "nested-class";
        if (te.getNestingKind() != NestingKind.TOP_LEVEL || recv != null) return null;
        String q = te.getQualifiedName().toString();
        String p = elems.getPackageOf(te).getQualifiedName().toString();
        if (single.contains(q)) return "import-class";
        if (p.equals("java.lang")) return "java-lang";
        if (p.equals(pkg)) {
          Pos d = declPos(te);
          return d != null && !d.file().equals(file) ? "same-package-class" : null;
        }
        return wild.contains(p) ? "import-wildcard" : null;
      }
      return null;
    }
  }

  static String q(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }

  static void write(Path to, List<Site> sites, String jdk, long seed, List<String> roots)
      throws java.io.IOException {
    sites = new ArrayList<>(sites);
    sites.sort(Comparator.comparing(Site::cat).thenComparing(Site::file).thenComparingInt(Site::offset));
    StringBuilder b = new StringBuilder("{\n");
    b.append("  \"oracle\": ").append(q("javac Trees, " + jdk)).append(",\n");
    b.append("  \"seed\": ").append(seed).append(",\n");
    b.append("  \"corpora\": [");
    for (int i = 0; i < roots.size(); i++) b.append(i > 0 ? ", " : "").append(q(roots.get(i)));
    b.append("],\n  \"cases\": [\n");
    Map<String, Integer> n = new HashMap<>();
    for (int i = 0; i < sites.size(); i++) {
      Site s = sites.get(i);
      int id = n.merge(s.cat(), 1, Integer::sum);
      b.append("    {\"id\":").append(q(s.cat() + "-" + id)).append(",\"category\":").append(q(s.cat()))
          .append(",\"file\":").append(q(s.file())).append(",\"line\":").append(s.line())
          .append(",\"column\":").append(s.col()).append(",\"offset\":").append(s.offset())
          .append(",\"name\":").append(q(s.name())).append(",\"kind\":").append(q(s.kind()));
      if (s.symbol() != null) {
        b.append(",\"external\":true,\"symbol\":").append(q(s.symbol())).append(",\"truth\":[]}");
      } else {
        Pos t = s.truth();
        b.append(",\"truth\":[{\"file\":").append(q(t.file())).append(",\"line\":").append(t.line())
            .append(",\"column\":").append(t.col()).append("}]}");
      }
      b.append(i + 1 < sites.size() ? ",\n" : "\n");
    }
    b.append("  ]\n}\n");
    Files.createDirectories(to.getParent());
    Files.writeString(to, b.toString());
    System.err.println("wrote " + repo.relativize(to) + " (" + sites.size() + " cases)");
  }
}
