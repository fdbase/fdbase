package main

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"text/tabwriter"

	"github.com/realchendahuang/fdbase/server/internal/evalkit"
)

func cmdEval(_ context.Context, env cliEnv, opts cliOptions, args []string) int {
	if len(args) == 0 {
		printEvalUsage(env.stderr)
		return ExitBadArgs
	}
	switch args[0] {
	case "help", "-h", "--help":
		printEvalUsage(env.stdout)
		return ExitOK
	case "run":
		return cmdEvalRun(env, opts, args[1:])
	default:
		writeErrJSON(env.stderr, fmt.Sprintf("unknown eval subcommand: %s", args[0]))
		printEvalUsage(env.stderr)
		return ExitBadArgs
	}
}

func printEvalUsage(w io.Writer) {
	fmt.Fprintln(w, `Usage:
  fdbase eval run <suite.yaml|dir> [--ontology <ontology.yaml>] [--json|--table]

Subcommands:
  run   Execute fdbase.eval/v1 ontology evaluation suite(s) in an isolated deterministic sandbox

Exit Codes:
  0  100% of eval assertions passed
  1  One or more eval assertions failed (including OSP/PSP leakage or HITL mismatch)
  2  Invalid CLI arguments, suite schema, or ontology schema`)
}

type evalRunAggregateReport struct {
	AllPassed bool                   `json:"all_passed"`
	Suites    int                    `json:"suites"`
	Total     int                    `json:"total"`
	Passed    int                    `json:"passed"`
	Failed    int                    `json:"failed"`
	Reports   []*evalkit.SuiteReport `json:"reports"`
}

func cmdEvalRun(env cliEnv, opts cliOptions, args []string) int {
	fsFlags := flag.NewFlagSet("eval run", flag.ContinueOnError)
	fsFlags.SetOutput(env.stderr)
	cf := bindCommonFlags(fsFlags, true)
	ontologyFlag := fsFlags.String("ontology", "", "Override path to ontology.yaml")

	pos, err := parseInterspersedFlags(fsFlags, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	opts, err = cf.apply(opts, env.getenv)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	if len(pos) != 1 {
		writeErrJSON(env.stderr, "usage: fdbase eval run <suite.yaml|dir> [--ontology <file>]")
		return ExitBadArgs
	}

	suitePaths, err := discoverEvalSuiteFiles(pos[0])
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}

	agg := evalRunAggregateReport{
		AllPassed: true,
		Suites:    len(suitePaths),
		Reports:   make([]*evalkit.SuiteReport, 0, len(suitePaths)),
	}
	runOpts := evalkit.RunOptions{
		OntologyPathOverride: strings.TrimSpace(*ontologyFlag),
	}

	for _, sp := range suitePaths {
		rep, rErr := evalkit.RunSuiteFile(sp, runOpts)
		if rErr != nil {
			writeErrJSON(env.stderr, rErr.Error())
			return ExitBadArgs
		}
		agg.Reports = append(agg.Reports, rep)
		agg.Total += rep.Total
		agg.Passed += rep.Passed
		agg.Failed += rep.Failed
		if !rep.AllPassed {
			agg.AllPassed = false
		}
	}

	exitCode := ExitOK
	if !agg.AllPassed {
		exitCode = ExitServerError
	}

	if opts.format == "json" {
		if len(agg.Reports) == 1 {
			return emitJSON(env, agg.Reports[0], exitCode)
		}
		return emitJSON(env, agg, exitCode)
	}

	var buf bytes.Buffer
	tw := tabwriter.NewWriter(&buf, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "SUITE\tCASE\tCATEGORY\tRESULT\tSTATUS\tDETAIL")
	for _, rep := range agg.Reports {
		for _, c := range rep.Cases {
			verdict := "PASS"
			detail := "-"
			if !c.Passed {
				verdict = "FAIL"
				detail = strings.Join(c.Failures, "; ")
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", rep.SuiteName, c.ID, c.Category, verdict, c.Status, detail)
		}
	}
	_ = tw.Flush()
	fmt.Fprintf(&buf, "\nSummary: %d/%d passed (%d failed) across %d suite(s)\n", agg.Passed, agg.Total, agg.Failed, agg.Suites)
	if err := writeOutputWithSpill(env.stdout, buf.Bytes(), env.tmpDir); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	return exitCode
}

func discoverEvalSuiteFiles(target string) ([]string, error) {
	clean := strings.TrimSpace(target)
	if clean == "" {
		return nil, errors.New("eval suite file or directory is required")
	}
	info, err := os.Stat(clean)
	if err != nil {
		return nil, fmt.Errorf("stat %q: %w", clean, err)
	}
	if !info.IsDir() {
		return []string{clean}, nil
	}
	var files []string
	err = filepath.WalkDir(clean, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		if d.IsDir() {
			if p != clean && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		lower := strings.ToLower(d.Name())
		if strings.HasSuffix(lower, ".yaml") || strings.HasSuffix(lower, ".yml") {
			files = append(files, p)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(files)
	if len(files) == 0 {
		return nil, fmt.Errorf("no *.yaml eval suite files found under %q", clean)
	}
	return files, nil
}
