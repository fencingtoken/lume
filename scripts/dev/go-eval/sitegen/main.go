// Command sitegen samples identifier sites from Go packages for the Lume Go
// navigation benchmark. It is a dev-time tool: it runs go/packages (and so the
// go command) on the developer machine, never in the app, tests or CI. The
// sites it writes are later answered by gopls (gen-truth.mjs) and the result
// is committed, so the benchmark itself needs neither go nor gopls.
//
// Categories come from go/types, so they describe what the identifier really
// is (a promoted field, a method of an instantiated generic type, ...), not
// what a text heuristic guesses.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/token"
	"go/types"
	"math/rand"
	"os"
	"sort"
	"strings"

	"golang.org/x/tools/go/packages"
)

type pos struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Col  int    `json:"col"`
}

type site struct {
	Category string   `json:"category"`
	Queries  []string `json:"queries"`
	File     string   `json:"file"`
	Line     int      `json:"line"`
	Col      int      `json:"col"`
	Offset   int      `json:"offset"`
	Name     string   `json:"name"`
	ObjKind  string   `json:"objKind"`
	Object   string   `json:"object"`
	Def      *pos     `json:"goTypesDef,omitempty"`
	objKey   string
}

func main() {
	dir := flag.String("dir", ".", "directory to run the go command in")
	patterns := flag.String("patterns", "./...", "comma-separated package patterns")
	quota := flag.Int("quota", 24, "sites per category")
	seed := flag.Int64("seed", 1, "sampling seed")
	out := flag.String("out", "", "output file (default stdout)")
	flag.Parse()

	cfg := &packages.Config{
		Mode: packages.NeedName | packages.NeedFiles | packages.NeedSyntax |
			packages.NeedTypes | packages.NeedTypesInfo | packages.NeedImports,
		Dir:   *dir,
		Tests: false,
	}
	pkgs, err := packages.Load(cfg, strings.Split(*patterns, ",")...)
	if err != nil {
		fmt.Fprintln(os.Stderr, "load:", err)
		os.Exit(1)
	}
	byCat := map[string][]site{}
	loaded := 0
	for _, pkg := range pkgs {
		if pkg.Types == nil || pkg.TypesInfo == nil {
			continue
		}
		loaded++
		c := newCollector(pkg)
		for _, file := range pkg.Syntax {
			if ast.IsGenerated(file) {
				continue
			}
			c.file(file)
		}
		for cat, list := range c.sites {
			byCat[cat] = append(byCat[cat], list...)
		}
	}
	rng := rand.New(rand.NewSource(*seed))
	var cats []string
	for cat := range byCat {
		cats = append(cats, cat)
	}
	sort.Strings(cats)
	var picked []site
	for _, cat := range cats {
		list := byCat[cat]
		sort.Slice(list, func(i, j int) bool {
			if list[i].File != list[j].File {
				return list[i].File < list[j].File
			}
			return list[i].Offset < list[j].Offset
		})
		rng.Shuffle(len(list), func(i, j int) { list[i], list[j] = list[j], list[i] })
		seen := map[string]bool{}
		n := 0
		limit := *quota
		if strings.HasPrefix(cat, "impl-") {
			// Oversampled: gen-truth.mjs keeps the first sites with results.
			limit *= 3
		}
		for _, s := range list {
			if n >= limit {
				break
			}
			if seen[s.objKey] {
				continue
			}
			seen[s.objKey] = true
			picked = append(picked, s)
			n++
		}
		fmt.Fprintf(os.Stderr, "%-22s %5d candidates, %3d picked\n", cat, len(list), n)
	}
	fmt.Fprintf(os.Stderr, "%d packages loaded, %d sites\n", loaded, len(picked))
	data, _ := json.MarshalIndent(picked, "", " ")
	if *out == "" {
		os.Stdout.Write(data)
		return
	}
	if err := os.WriteFile(*out, data, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func position(fset *token.FileSet, p token.Pos) *pos {
	if !p.IsValid() {
		return nil
	}
	at := fset.Position(p)
	if at.Filename == "" {
		return nil
	}
	return &pos{File: at.Filename, Line: at.Line, Col: at.Column}
}

func objKind(obj types.Object) string {
	switch o := obj.(type) {
	case *types.Var:
		if o.IsField() {
			return "field"
		}
		return "var"
	case *types.Func:
		if sig, ok := o.Type().(*types.Signature); ok && sig.Recv() != nil {
			return "method"
		}
		return "func"
	case *types.TypeName:
		return "type"
	case *types.Const:
		return "const"
	case *types.PkgName:
		return "package"
	case *types.Builtin:
		return "builtin"
	case *types.Nil:
		return "nil"
	}
	return "other"
}
