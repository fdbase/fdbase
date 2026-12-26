package db

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func resolveTestDatabaseURL() string {
	for _, k := range []string{"FDBASE_TEST_DATABASE_URL", "FDBASE_DATABASE_DIRECT_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	// Probe standard local developer PG17 endpoints if unset.
	for _, candidate := range []string{
		"postgres://fdbase:fdbase@127.0.0.1:5435/fdbase_test?sslmode=disable",
		"postgres://fdbase:fdbase@127.0.0.1:5435/fdbase?sslmode=disable",
		"postgres://postgres:postgres@127.0.0.1:5435/postgres?sslmode=disable",
		"postgres://fdbase:fdbase@127.0.0.1:5432/fdbase?sslmode=disable",
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		pool, err := pgxpool.New(ctx, candidate)
		if err == nil {
			if pingErr := pool.Ping(ctx); pingErr == nil {
				pool.Close()
				cancel()
				return candidate
			}
			pool.Close()
		}
		cancel()
	}
	return ""
}

func TestPGNotificationMuxValidation(t *testing.T) {
	var nilMux *PGNotificationMux
	if _, err := nilMux.Subscribe(context.Background(), NotificationSubscriptionConfig{Channel: "valid_ch"}); !errors.Is(err, ErrNilListenPool) {
		t.Fatalf("expected ErrNilListenPool on nil mux, got %v", err)
	}
	if nilMux.IsConnected() || nilMux.ActiveChannels() != 0 || nilMux.ActiveSubscribers() != 0 {
		t.Fatalf("expected zero state on nil mux")
	}

	mux := NewPGNotificationMux(new(pgxpool.Pool), nil)
	if _, err := mux.Subscribe(context.Background(), NotificationSubscriptionConfig{Channel: "bad-channel;DROP"}); !errors.Is(err, ErrInvalidIdentifier) {
		t.Fatalf("expected ErrInvalidIdentifier for invalid channel, got %v", err)
	}
	mux.Close()
	if _, err := mux.Subscribe(context.Background(), NotificationSubscriptionConfig{Channel: "valid_ch"}); !errors.Is(err, ErrNotificationMuxClosed) {
		t.Fatalf("expected ErrNotificationMuxClosed after Close, got %v", err)
	}
}

func TestPGNotificationMuxMultiplexesFiveChannelsOnSingleConn(t *testing.T) {
	dsn := resolveTestDatabaseURL()
	if dsn == "" {
		t.Skip("no PostgreSQL 17 instance available for live PGNotificationMux test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// Constrain MaxConns to 2: 1 connection for multiplexed LISTEN across 5 channels + 1 connection for pg_notify/admin queries!
	// Without multiplexing, 5 channels would immediately deadlock/starve a MaxConns=2 pool.
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	cfg.MaxConns = 2
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("new pool: %v", err)
	}
	defer func() {
		CloseSharedNotificationMux(pool)
		pool.Close()
	}()

	mux := SharedNotificationMux(pool)
	suffix := fmt.Sprintf("%d", time.Now().UnixNano()%1_000_000)
	channels := []string{
		"fdb_mux_jobs_" + suffix,
		"fdb_mux_tbl_" + suffix,
		"fdb_mux_calc_" + suffix,
		"fdb_mux_wb_" + suffix,
		"fdb_mux_conn_" + suffix,
	}

	recvChs := make([]chan string, len(channels))
	readyChs := make([]chan struct{}, len(channels))
	unsubs := make([]func(), len(channels))
	var disconnectCount atomic.Int32

	for i, ch := range channels {
		idx := i
		recvChs[idx] = make(chan string, 4)
		readyChs[idx] = make(chan struct{}, 4)
		unsub, subErr := mux.Subscribe(ctx, NotificationSubscriptionConfig{
			Channel: ch,
			OnConnect: func() {
				select {
				case readyChs[idx] <- struct{}{}:
				default:
				}
			},
			OnDisconnect: func() {
				disconnectCount.Add(1)
			},
			OnNotify: func(_, payload string) {
				select {
				case recvChs[idx] <- payload:
				default:
				}
			},
		})
		if subErr != nil {
			t.Fatalf("Subscribe(%s): %v", ch, subErr)
		}
		unsubs[idx] = unsub

		// Wait for each dynamically added channel to activate before adding the next, exercising live reconfigure!
		select {
		case <-readyChs[idx]:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for OnConnect on channel %d (%s)", idx, ch)
		}
	}

	if got := pool.Stat().AcquiredConns(); got != 1 {
		t.Fatalf("expected exactly 1 acquired Direct connection for 5 multiplexed LISTEN channels, got %d", got)
	}
	if mux.ActiveChannels() != 5 || mux.ActiveSubscribers() != 5 {
		t.Fatalf("unexpected active counts: channels=%d subscribers=%d", mux.ActiveChannels(), mux.ActiveSubscribers())
	}

	// Send a distinct notification on every channel using the 2nd pool connection and verify exact routing.
	for i, ch := range channels {
		want := fmt.Sprintf("msg_%d", i)
		if _, err := pool.Exec(ctx, `SELECT pg_notify($1, $2)`, ch, want); err != nil {
			t.Fatalf("pg_notify(%s): %v", ch, err)
		}
		select {
		case got := <-recvChs[i]:
			if got != want {
				t.Fatalf("channel %s got payload %q, want %q", ch, got, want)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for notification on channel %s", ch)
		}
	}

	// Terminate the single LISTEN backend and verify automatic reconnect + OnConnect recovery across all 5 channels.
	var terminated int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::int FROM (
			SELECT pg_terminate_backend(pid)
			FROM pg_stat_activity
			WHERE datname = current_database()
			  AND pid <> pg_backend_pid()
			  AND query ILIKE 'LISTEN fdb_mux_%'
		) t
	`).Scan(&terminated); err == nil && terminated > 0 {
		for i, ch := range channels {
			select {
			case <-readyChs[i]:
			case <-time.After(5 * time.Second):
				t.Fatalf("channel %s did not reconnect after backend termination", ch)
			}
		}
		if _, err := pool.Exec(ctx, `SELECT pg_notify($1, 'after_reconnect')`, channels[0]); err != nil {
			t.Fatalf("pg_notify after reconnect: %v", err)
		}
		select {
		case got := <-recvChs[0]:
			if got != "after_reconnect" {
				t.Fatalf("got %q after reconnect, want after_reconnect", got)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for notification after reconnect")
		}
	}

	// Unsubscribe all 5 channels and verify the single connection is released back (AcquiredConns == 0).
	for _, unsub := range unsubs {
		unsub()
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if pool.Stat().AcquiredConns() == 0 && !mux.IsConnected() {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got := pool.Stat().AcquiredConns(); got != 0 {
		t.Fatalf("expected 0 acquired connections after all subscribers unsubscribed, got %d", got)
	}
}
