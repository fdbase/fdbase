package ops

import "errors"

var (
	// ErrInvalidInput indicates malformed caller parameters (HTTP 400).
	ErrInvalidInput = errors.New("ops: invalid input")
	// ErrNotFound indicates the requested organization or user record does not exist (HTTP 404).
	ErrNotFound = errors.New("ops: not found")
	// ErrDatabaseRequired indicates a PostgreSQL pool is required for the requested operation.
	ErrDatabaseRequired = errors.New("ops: database pool is required")
	// ErrFullDumpRequired indicates a full pg_dump backup was required (e.g. upgrade preflight),
	// but pg_dump was unavailable or failed and no external PITR backup was declared.
	ErrFullDumpRequired = errors.New("ops: full pg_dump backup is required")
)
