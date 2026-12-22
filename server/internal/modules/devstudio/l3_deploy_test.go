package devstudio

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPG17L3BlueGreenDeployHealthCheckRollbackAndLogs(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	svc, err := NewService(ServiceConfig{
		Pool:         fx.pool,
		DirectPool:   fx.pool,
		Vault:        fx.vault,
		EventBus:     fx.bus,
		ArtifactsDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	slug := "l3-svc-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    slug,
		Name:    "L3 ERP Worker",
		Kind:    AppKindContainer,
	})
	if err != nil {
		t.Fatalf("RegisterApp failed: %v", err)
	}

	// Subscribe to live logs before deployment to assert SSE streaming works end-to-end.
	logCh, cancelSub, err := svc.SubscribeAppLogs(ctx, app.ID)
	if err != nil {
		t.Fatalf("SubscribeAppLogs failed: %v", err)
	}
	defer cancelSub()

	// 1. Deploy v1.0.0 with passing health probe -> blue slot active.
	resV1, err := svc.DeployL3BlueGreen(ctx, L3DeployInput{
		AppID:           app.ID,
		Version:         "v1.0.0",
		Image:           "registry.local/erp-worker:v1.0.0",
		HealthcheckPath: "/healthz",
		HealthProbeFunc: func(_ context.Context, target string) error {
			if !strings.HasSuffix(target, "/healthz") {
				return fmt.Errorf("unexpected healthcheck target %q", target)
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("DeployL3BlueGreen v1 failed: %v", err)
	}
	wantStages := []string{DeployStageBuilding, DeployStageStaging, DeployStageHealthChecking, DeployStageActive}
	if !reflect.DeepEqual(resV1.Stages, wantStages) {
		t.Fatalf("unexpected v1 stages: got %v, want %v", resV1.Stages, wantStages)
	}
	if resV1.Slot != DeploySlotBlue || resV1.ActiveVersion != "v1.0.0" || !resV1.HealthPassed || resV1.RolledBack {
		t.Fatalf("unexpected v1 result: %+v", resV1)
	}

	gotApp, err := svc.GetApp(ctx, fx.orgID, app.ID)
	if err != nil {
		t.Fatalf("GetApp after v1 failed: %v", err)
	}
	if gotApp.ActiveReleaseVersion != "v1.0.0" {
		t.Fatalf("expected DB active_release_version=v1.0.0, got %q", gotApp.ActiveReleaseVersion)
	}

	// 2. Deploy v2.0.0 with FAILING health probe -> zero-downtime stay on v1.0.0 (blue).
	resFail, err := svc.DeployL3BlueGreen(ctx, L3DeployInput{
		AppID:           app.ID,
		Version:         "v2.0.0",
		Image:           "registry.local/erp-worker:v2.0.0-broken",
		HealthcheckPath: "/ready",
		HealthProbeFunc: func(_ context.Context, _ string) error {
			return errors.New("dial tcp 10.0.0.2:8080: connection refused")
		},
	})
	if !errors.Is(err, ErrHealthCheckFailed) {
		t.Fatalf("expected ErrHealthCheckFailed, got %v", err)
	}
	if resFail == nil {
		t.Fatalf("expected structured L3DeployResult on health failure")
	}
	if resFail.Stage != DeployStageFailed || resFail.HealthPassed || !resFail.RolledBack {
		t.Fatalf("unexpected failed deploy state: %+v", resFail)
	}
	if resFail.ActiveVersion != "v1.0.0" || resFail.PreviousActiveVersion != "v1.0.0" || resFail.Slot != DeploySlotBlue {
		t.Fatalf("expected zero-downtime preservation of v1.0.0 on blue slot, got %+v", resFail)
	}

	// Verify DB active release was NOT mutated on failed health check.
	afterFail, err := svc.GetApp(ctx, fx.orgID, app.ID)
	if err != nil {
		t.Fatalf("GetApp after failed v2 failed: %v", err)
	}
	if afterFail.ActiveReleaseVersion != "v1.0.0" || len(afterFail.Releases) != 1 {
		t.Fatalf("expected zero-downtime DB preservation (v1.0.0, 1 release), got active=%q releases=%d",
			afterFail.ActiveReleaseVersion, len(afterFail.Releases))
	}

	// 3. Re-deploy fixed v2.0.0 with passing health probe -> green slot active, previous=v1.0.0.
	resV2, err := svc.DeployL3BlueGreen(ctx, L3DeployInput{
		AppID:           app.ID,
		Version:         "v2.0.0",
		Image:           "registry.local/erp-worker:v2.0.0",
		HealthcheckPath: "/ready",
		HealthProbeFunc: func(_ context.Context, _ string) error { return nil },
	})
	if err != nil {
		t.Fatalf("DeployL3BlueGreen v2 fixed failed: %v", err)
	}
	if resV2.Slot != DeploySlotGreen || resV2.PreviousSlot != DeploySlotBlue {
		t.Fatalf("expected blue->green slot switch, got slot=%q prev=%q", resV2.Slot, resV2.PreviousSlot)
	}
	if resV2.ActiveVersion != "v2.0.0" || resV2.PreviousActiveVersion != "v1.0.0" || !resV2.HealthPassed {
		t.Fatalf("unexpected v2 deploy result: %+v", resV2)
	}

	// 4. One-click rollback switches traffic back to blue slot (v1.0.0).
	rolled, err := svc.RollbackL3Slot(ctx, app.ID, "")
	if err != nil {
		t.Fatalf("RollbackL3Slot failed: %v", err)
	}
	if rolled.ActiveVersion != "v1.0.0" || rolled.Slot != DeploySlotBlue || rolled.PreviousSlot != DeploySlotGreen || !rolled.RolledBack {
		t.Fatalf("unexpected L3 rollback result: %+v", rolled)
	}
	afterRollback, err := svc.GetApp(ctx, fx.orgID, app.ID)
	if err != nil {
		t.Fatalf("GetApp after rollback failed: %v", err)
	}
	if afterRollback.ActiveReleaseVersion != "v1.0.0" {
		t.Fatalf("expected DB active_release_version=v1.0.0 after rollback, got %q", afterRollback.ActiveReleaseVersion)
	}

	// 5. Verify live subscriber received structured logs including failure error & active stages.
	var received []DeployLogEntry
	deadline := time.After(2 * time.Second)
	for len(received) < 10 {
		select {
		case entry := <-logCh:
			received = append(received, entry)
		case <-deadline:
			t.Fatalf("timed out waiting for live log entries, got %d", len(received))
		}
	}
	hasHealthErr := false
	hasRollback := false
	hasActive := false
	for _, entry := range received {
		if entry.Stage == DeployStageHealthChecking && entry.Level == "error" {
			hasHealthErr = true
		}
		if entry.Stage == "rollback" {
			hasRollback = true
		}
		if entry.Stage == DeployStageActive && entry.Level == "info" {
			hasActive = true
		}
	}
	if !hasHealthErr || !hasRollback || !hasActive {
		t.Fatalf("expected health error, rollback, and active logs; got err=%v rollback=%v active=%v",
			hasHealthErr, hasRollback, hasActive)
	}
}

func TestPG17L3HTTPHealthProbe(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var healthy atomic.Bool
	healthy.Store(true)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			http.NotFound(w, r)
			return
		}
		if healthy.Load() {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"ok":false}`))
	}))
	defer ts.Close()

	svc, err := NewService(ServiceConfig{
		Pool:       fx.pool,
		DirectPool: fx.pool,
		Vault:      fx.vault,
		EventBus:   fx.bus,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	slug := "l3-http-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:       fx.orgID,
		Slug:        slug,
		Name:        "L3 HTTP Probe App",
		Kind:        AppKindContainer,
		UpstreamURL: ts.URL,
	})
	if err != nil {
		t.Fatalf("RegisterApp failed: %v", err)
	}

	// HTTP 200 passes.
	resOK, err := svc.DeployL3BlueGreen(ctx, L3DeployInput{
		AppID:           app.ID,
		Version:         "v1.0.0",
		Image:           "registry.local/web:v1",
		HealthcheckPath: "/healthz",
	})
	if err != nil || !resOK.HealthPassed || resOK.Slot != DeploySlotBlue {
		t.Fatalf("expected HTTP 200 probe pass, got res=%+v err=%v", resOK, err)
	}

	// HTTP 503 fails and preserves v1.0.0.
	healthy.Store(false)
	resBad, err := svc.DeployL3BlueGreen(ctx, L3DeployInput{
		AppID:           app.ID,
		Version:         "v2.0.0",
		Image:           "registry.local/web:v2",
		HealthcheckPath: "/healthz",
	})
	if !errors.Is(err, ErrHealthCheckFailed) {
		t.Fatalf("expected ErrHealthCheckFailed on HTTP 503, got %v", err)
	}
	if resBad.ActiveVersion != "v1.0.0" || !resBad.RolledBack {
		t.Fatalf("expected rollback to v1.0.0 on HTTP 503, got %+v", resBad)
	}
}

func TestLogHubRingBufferAndConcurrentSubscribersRace(t *testing.T) {
	hub := NewLogHub(DefaultLogHubCapacity)
	appID := "app-ring-test"

	// 1. Verify exact 200-entry ring buffer eviction & chronological ordering.
	for i := 1; i <= 350; i++ {
		e := hub.Append(appID, "info", "building", fmt.Sprintf("msg-%d", i))
		if e.Seq != int64(i) {
			t.Fatalf("expected seq=%d, got %d", i, e.Seq)
		}
	}

	all := hub.History(appID, 0)
	if len(all) != DefaultLogHubCapacity {
		t.Fatalf("expected ring capacity %d, got %d", DefaultLogHubCapacity, len(all))
	}
	if all[0].Seq != 151 || all[len(all)-1].Seq != 350 {
		t.Fatalf("expected seq window [151..350], got [%d..%d]", all[0].Seq, all[len(all)-1].Seq)
	}

	last10 := hub.History(appID, 10)
	if len(last10) != 10 || last10[0].Seq != 341 || last10[9].Seq != 350 {
		t.Fatalf("unexpected History(10): len=%d first=%d last=%d", len(last10), last10[0].Seq, last10[len(last10)-1].Seq)
	}

	since := hub.HistorySince(appID, 345)
	if len(since) != 5 || since[0].Seq != 346 || since[4].Seq != 350 {
		t.Fatalf("unexpected HistorySince(345): %+v", since)
	}

	// Empty app returns non-nil empty slice.
	empty := hub.History("unknown-app", 10)
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice for unknown app, got %#v", empty)
	}

	// 2. High-concurrency multi-publisher + multi-subscriber stress test (verified under -race).
	const (
		concurrentApp = "app-race-stream"
		publishers    = 8
		msgsPerPub    = 60
		subscribers   = 12
	)

	var (
		subWG       sync.WaitGroup
		pubWG       sync.WaitGroup
		totalRecv   atomic.Int64
		readySubs   sync.WaitGroup
		cancels     = make([]func(), subscribers)
		cancelMu    sync.Mutex
	)

	readySubs.Add(subscribers)
	for i := 0; i < subscribers; i++ {
		idx := i
		subWG.Add(1)
		go func() {
			defer subWG.Done()
			ch, cancel := hub.Subscribe(concurrentApp)
			cancelMu.Lock()
			cancels[idx] = cancel
			cancelMu.Unlock()
			readySubs.Done()

			// Half of subscribers disconnect early to exercise concurrent cancel + Append safety.
			limit := msgsPerPub * publishers
			if idx%2 == 0 {
				limit = 15
			}
			count := 0
			for range ch {
				count++
				totalRecv.Add(1)
				if count >= limit {
					// Double-cancel must be idempotent and panic-free.
					cancel()
					cancel()
					return
				}
			}
		}()
	}

	readySubs.Wait()

	// Concurrent History readers alongside publishers and subscribers.
	stopReaders := make(chan struct{})
	var readerWG sync.WaitGroup
	for r := 0; r < 4; r++ {
		readerWG.Add(1)
		go func() {
			defer readerWG.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
					h := hub.History(concurrentApp, 50)
					if len(h) > 50 {
						t.Errorf("history exceeded limit: %d", len(h))
					}
				}
			}
		}()
	}

	for p := 0; p < publishers; p++ {
		pid := p
		pubWG.Add(1)
		go func() {
			defer pubWG.Done()
			for m := 0; m < msgsPerPub; m++ {
				hub.Append(concurrentApp, "info", "staging", fmt.Sprintf("pub=%d msg=%d", pid, m))
			}
		}()
	}

	pubWG.Wait()
	close(stopReaders)
	readerWG.Wait()

	// Cancel remaining open subscribers cleanly.
	cancelMu.Lock()
	for _, cancel := range cancels {
		if cancel != nil {
			cancel()
		}
	}
	cancelMu.Unlock()
	subWG.Wait()

	if totalRecv.Load() == 0 {
		t.Fatalf("expected subscribers to receive streamed log entries")
	}

	finalHist := hub.History(concurrentApp, 0)
	if len(finalHist) != DefaultLogHubCapacity {
		t.Fatalf("expected bounded 200 history entries after %d writes, got %d", publishers*msgsPerPub, len(finalHist))
	}
	if finalHist[len(finalHist)-1].Seq != int64(publishers*msgsPerPub) {
		t.Fatalf("expected final seq=%d, got %d", publishers*msgsPerPub, finalHist[len(finalHist)-1].Seq)
	}
}
