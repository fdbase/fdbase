package ops

import "errors"

var (
	// ErrInvalidInput indicates malformed caller parameters (HTTP 400).
	ErrInvalidInput = errors.New("ops: invalid input")
	// ErrNotFound indicates the requested organization or user record does not exist (HTTP 404).
	ErrNotFound = errors.New("ops: not found")
	// ErrDatabaseRequired indicates a PostgreSQL pool is required for the requested operation.
	ErrDatabaseRequired = errors.New("ops: database pool is required")
)
