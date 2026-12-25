package osdkgen

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Language identifies a supported strongly-typed OSDK target language.
type Language string

const (
	LangTypeScript Language = "ts"
	LangPython     Language = "python"
	LangGo         Language = "go"
)

// Options controls optional code generation settings.
type Options struct {
	// PackageName overrides the generated Go package name (default: "<namespace>sdk").
	PackageName string
}

// GeneratedFile describes a single deterministic file emitted by Generate.
type GeneratedFile struct {
	Path   string `json:"path"`
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// GenerateResult summarizes an OSDK codegen invocation.
type GenerateResult struct {
	Namespace string          `json:"namespace"`
	Language  Language        `json:"language"`
	OutDir    string          `json:"out_dir"`
	Files     []GeneratedFile `json:"files"`
}

// ParseLanguage normalizes user-provided language identifiers.
func ParseLanguage(raw string) (Language, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ts", "typescript":
		return LangTypeScript, nil
	case "py", "python":
		return LangPython, nil
	case "go", "golang":
		return LangGo, nil
	default:
		return "", fmt.Errorf("unsupported --lang %q (expected ts, python, or go)", raw)
	}
}

// GenerateFiles generates deterministic, zero-external-dependency OSDK source files in memory.
func GenerateFiles(schema *extsdk.OntologySchema, lang Language, opts Options) (map[string][]byte, error) {
	if schema == nil {
		return nil, errors.New("osdkgen: ontology schema is nil")
	}
	if err := schema.Validate(); err != nil {
		return nil, fmt.Errorf("osdkgen: invalid ontology schema: %w", err)
	}
	norm := normalizeSchemaForCodegen(schema)
	switch lang {
	case LangTypeScript:
		return generateTypeScript(norm)
	case LangPython:
		return generatePython(norm)
	case LangGo:
		return generateGo(norm, opts)
	default:
		return nil, fmt.Errorf("osdkgen: unsupported language %q", lang)
	}
}

// Generate generates OSDK files and writes them deterministically into outDir.
func Generate(schema *extsdk.OntologySchema, lang Language, outDir string, opts Options) (*GenerateResult, error) {
	if strings.TrimSpace(outDir) == "" {
		return nil, errors.New("osdkgen: outDir is required")
	}
	files, err := GenerateFiles(schema, lang, opts)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, fmt.Errorf("osdkgen: create outDir %q: %w", outDir, err)
	}

	paths := make([]string, 0, len(files))
	for p := range files {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	res := &GenerateResult{
		Namespace: schema.Namespace,
		Language:  lang,
		OutDir:    outDir,
		Files:     make([]GeneratedFile, 0, len(paths)),
	}
	for _, rel := range paths {
		data := files[rel]
		full := filepath.Join(outDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return nil, fmt.Errorf("osdkgen: mkdir for %s: %w", rel, err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			return nil, fmt.Errorf("osdkgen: write %s: %w", rel, err)
		}
		sum := sha256.Sum256(data)
		res.Files = append(res.Files, GeneratedFile{
			Path:   rel,
			Bytes:  len(data),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	return res, nil
}

type normalizedSchema struct {
	Namespace          string
	Description        string
	Interfaces         []extsdk.InterfaceDef
	InterfacePropDefs  map[string]map[string]extsdk.PropertyDef
	ObjectTypeNames    map[string]bool
	ObjectTypes        []extsdk.ObjectTypeDef
	LinkTypes          []extsdk.LinkTypeDef
	ActionTypes        []extsdk.ActionTypeDef
	LinksByFromObj     map[string][]extsdk.LinkTypeDef
}

func normalizeSchemaForCodegen(s *extsdk.OntologySchema) *normalizedSchema {
	objs := make([]extsdk.ObjectTypeDef, len(s.ObjectTypes))
	objTypeNames := make(map[string]bool, len(s.ObjectTypes))
	for i, o := range s.ObjectTypes {
		cp := o
		cp.Properties = append([]extsdk.PropertyDef(nil), o.Properties...)
		sort.Slice(cp.Properties, func(a, b int) bool {
			return cp.Properties[a].Key < cp.Properties[b].Key
		})
		objs[i] = cp
		objTypeNames[toPascalCase(o.ID)] = true
	}
	sort.Slice(objs, func(i, j int) bool { return objs[i].ID < objs[j].ID })

	ifaces := make([]extsdk.InterfaceDef, len(s.Interfaces))
	for i, iface := range s.Interfaces {
		cp := iface
		cp.Properties = append([]string(nil), iface.Properties...)
		sort.Strings(cp.Properties)
		ifaces[i] = cp
	}
	sort.Slice(ifaces, func(i, j int) bool { return ifaces[i].ID < ifaces[j].ID })

	ifacePropDefs := make(map[string]map[string]extsdk.PropertyDef, len(ifaces))
	for _, iface := range ifaces {
		propDefs := make(map[string]extsdk.PropertyDef, len(iface.Properties))
		for _, pKey := range iface.Properties {
			inferred := inferInterfacePropertyDef(iface.ID, pKey, objs)
			propDefs[pKey] = inferred
		}
		ifacePropDefs[iface.ID] = propDefs
	}

	links := append([]extsdk.LinkTypeDef(nil), s.LinkTypes...)
	sort.Slice(links, func(i, j int) bool { return links[i].ID < links[j].ID })

	linksByFrom := make(map[string][]extsdk.LinkTypeDef)
	for _, lt := range links {
		linksByFrom[lt.From] = append(linksByFrom[lt.From], lt)
	}

	acts := make([]extsdk.ActionTypeDef, len(s.ActionTypes))
	for i, a := range s.ActionTypes {
		cp := a
		cp.Parameters = append([]extsdk.ActionParamDef(nil), a.Parameters...)
		// Preserve deterministic order by parameter name while keeping required first for ergonomic signatures.
		sort.Slice(cp.Parameters, func(x, y int) bool {
			if cp.Parameters[x].Required != cp.Parameters[y].Required {
				return cp.Parameters[x].Required
			}
			return cp.Parameters[x].Name < cp.Parameters[y].Name
		})
		acts[i] = cp
	}
	sort.Slice(acts, func(i, j int) bool { return acts[i].ID < acts[j].ID })

	return &normalizedSchema{
		Namespace:         s.Namespace,
		Description:       s.Description,
		Interfaces:        ifaces,
		InterfacePropDefs: ifacePropDefs,
		ObjectTypeNames:   objTypeNames,
		ObjectTypes:       objs,
		LinkTypes:         links,
		ActionTypes:       acts,
		LinksByFromObj:    linksByFrom,
	}
}

func inferInterfacePropertyDef(ifaceID, ifaceProp string, objs []extsdk.ObjectTypeDef) extsdk.PropertyDef {
	out := extsdk.PropertyDef{Key: ifaceProp, Type: extsdk.PropTypeText}
	var (
		matchedType extsdk.PropertyType
		seenAny     bool
		mixed       bool
	)
	for _, obj := range objs {
		implements := false
		for _, impl := range obj.Implements {
			if impl == ifaceID {
				implements = true
				break
			}
		}
		if !implements {
			continue
		}
		mappedKey := ifaceProp
		if obj.InterfaceMappings != nil {
			if m, ok := obj.InterfaceMappings[ifaceID]; ok {
				if mk, exists := m[ifaceProp]; exists && strings.TrimSpace(mk) != "" {
					mappedKey = mk
				}
			}
		}
		for _, prop := range obj.Properties {
			if prop.Key != mappedKey {
				continue
			}
			if !seenAny {
				matchedType = prop.Type
				seenAny = true
			} else if matchedType != prop.Type {
				mixed = true
			}
			if prop.Sensitivity == extsdk.SensitivityConfidential || prop.Sensitivity == extsdk.SensitivityRestricted {
				out.Sensitivity = prop.Sensitivity
			}
			break
		}
	}
	if seenAny && !mixed {
		out.Type = matchedType
	} else if mixed {
		out.Type = extsdk.PropTypeJSON
	}
	return out
}

func interfaceTypeName(s *normalizedSchema, ifaceID string) string {
	base := toPascalCase(ifaceID)
	if s != nil && s.ObjectTypeNames[base] {
		return base + "Interface"
	}
	return base
}

func toPascalCase(ident string) string {
	parts := strings.Split(ident, "_")
	var b strings.Builder
	for _, p := range parts {
		if p == "" {
			continue
		}
		b.WriteString(strings.ToUpper(p[:1]))
		if len(p) > 1 {
			b.WriteString(p[1:])
		}
	}
	if b.Len() == 0 {
		return "Item"
	}
	return b.String()
}

func toCamelCase(ident string) string {
	p := toPascalCase(ident)
	if len(p) == 0 {
		return "item"
	}
	return strings.ToLower(p[:1]) + p[1:]
}

func toGoPackageName(ns, override string) string {
	cand := strings.TrimSpace(override)
	if cand == "" {
		cand = strings.ReplaceAll(ns, "_", "") + "sdk"
	}
	var b strings.Builder
	for i := 0; i < len(cand); i++ {
		c := cand[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9' && b.Len() > 0) {
			b.WriteByte(c)
		} else if c >= 'A' && c <= 'Z' {
			b.WriteByte(c + ('a' - 'A'))
		}
	}
	res := b.String()
	if res == "" {
		return "fdbasesdk"
	}
	if token.Lookup(res) != token.IDENT {
		res += "sdk"
	}
	return res
}

func escapeStringLiteral(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`, "\r", `\r`, "\t", `\t`)
	return r.Replace(s)
}
