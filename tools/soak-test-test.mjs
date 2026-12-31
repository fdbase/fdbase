#!/usr/bin/env node
/**
 * Offline unit tests for `tools/soak-test.mjs`.
 * Auto-discovered by `make test-tools`.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_OPTIONS,
  SseFrameParser,
  SseRevTracker,
  evaluateSoakReport,
  parseCliArgs,
  summarizeLatencies,
} from './soak-test.mjs';

function makeHealthyReport(overrides = {}) {
  return {
    panics: 0,
    serverExitedEarly: false,
    cleanShutdown: true,
    http5xx: 0,
    totalApiRequests: 1200,
    totalSseEvents: 4500,
    totalSseReconnects: 300,
    outOfOrderEvents: 0,
    droppedEvents: 0,
    preSseFdCount: 28,
    baselineFdCount: 132,
    peakSteadyFdCount: 140,
    postDrainFdCount: 30,
    baselineRssKb: 100_000,
    peakSteadyRssKb: 108_000,
    postDrainRssKb: 102_000,
    ...overrides,
  };
}

test('SseFrameParser handles chunked frames, multi-line data, CRLF/LF, comments, and resync', () => {
  const parser = new SseFrameParser();

  // Comment-only keep-alive should be ignored
  assert.deepEqual(parser.feed(': keep-alive\n\n'), []);

  // Chunked frame split mid-line and mid-JSON with CRLF
  assert.deepEqual(parser.feed('id: 42\r\nevent: system\r\ndata: {"rev":42,'), []);
  const frames1 = parser.feed('"type":"approval_created"}\r\n\r\n');
  assert.equal(frames1.length, 1);
  assert.equal(frames1[0].id, '42');
  assert.equal(frames1[0].event, 'system');
  assert.equal(frames1[0].json.rev, 42);
  assert.equal(frames1[0].json.type, 'approval_created');

  // Multi-line data + explicit event: resync in a single chunk
  const frames2 = parser.feed(
    'id: 43\nevent: custom\ndata: line one\ndata: line two\n\n' +
      ': another comment\nid: 99\nevent: resync\ndata: {"rev":99,"type":"resync_required","current_rev":99}\n\n',
  );
  assert.equal(frames2.length, 2);
  assert.equal(frames2[0].id, '43');
  assert.equal(frames2[0].data, 'line one\nline two');
  assert.equal(frames2[0].json, null);

  assert.equal(frames2[1].id, '99');
  assert.equal(frames2[1].event, 'resync');
  assert.equal(frames2[1].json.current_rev, 99);
});

test('SseRevTracker accepts strictly monotonic revs, heartbeats, and clean resync resets', () => {
  const tracker = new SseRevTracker({ expectContiguous: true });

  assert.equal(
    tracker.onFrame({ id: '10', event: 'system', json: { rev: 10, type: 'approval_created' } }).kind,
    'event',
  );
  assert.equal(
    tracker.onFrame({ id: '11', event: 'system', json: { rev: 11, type: 'approval_decided' } }).kind,
    'event',
  );
  // Heartbeat repeats current_rev=11 — must NOT trigger out-of-order
  assert.equal(
    tracker.onFrame({ id: '11', event: 'system', json: { rev: 11, type: 'heartbeat' } }).kind,
    'heartbeat',
  );
  assert.equal(
    tracker.onFrame({ id: '12', event: 'system', json: { rev: 12, type: 'removed' } }).kind,
    'event',
  );

  // Explicit resync jumps cleanly to rev 600
  assert.equal(
    tracker.onFrame({
      id: '600',
      event: 'system',
      json: {
        rev: 600,
        type: 'resync_required',
        requested_since: 12,
        oldest_available_rev: 89,
        current_rev: 600,
      },
    }).kind,
    'resync',
  );
  assert.equal(tracker.lastRev, 600);
  assert.equal(tracker.resyncCount, 1);

  assert.equal(
    tracker.onFrame({ id: '601', event: 'system', json: { rev: 601, type: 'approval_created' } })
      .kind,
    'event',
  );
  assert.equal(tracker.outOfOrderCount, 0);
  assert.equal(tracker.droppedCount, 0);
  assert.equal(tracker.eventCount, 4);
  assert.equal(tracker.heartbeatCount, 1);
});

test('SseRevTracker catches out-of-order revs and silent drops without resync', () => {
  const tracker = new SseRevTracker({ expectContiguous: true });

  tracker.onFrame({ id: '5', event: 'system', json: { rev: 5, type: 'approval_created' } });
  // Duplicate / out-of-order rev <= lastRev
  const dup = tracker.onFrame({
    id: '5',
    event: 'system',
    json: { rev: 5, type: 'approval_created' },
  });
  assert.equal(dup.kind, 'out_of_order');

  const older = tracker.onFrame({
    id: '4',
    event: 'system',
    json: { rev: 4, type: 'approval_created' },
  });
  assert.equal(older.kind, 'out_of_order');
  assert.equal(tracker.outOfOrderCount, 2);

  // Silent drop: jumps from 5 directly to 8 (missing revs 6 and 7) without resync
  const drop = tracker.onFrame({
    id: '8',
    event: 'system',
    json: { rev: 8, type: 'removed' },
  });
  assert.equal(drop.kind, 'dropped');
  assert.equal(drop.gap, 2);
  assert.equal(tracker.droppedCount, 2);
  assert.equal(tracker.lastRev, 8);
});

test('evaluateSoakReport passes a healthy soak summary', () => {
  const result = evaluateSoakReport(makeHealthyReport(), {
    maxRssGrowthPct: 20,
    maxFdDelta: 64,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
  assert.equal(result.metrics.rssGrowthPct, 8);
  assert.equal(result.metrics.postDrainFdDelta, 2);
  assert.equal(result.metrics.steadyFdDelta, 8);
});

test('evaluateSoakReport rejects RSS growth > 20%', () => {
  const result = evaluateSoakReport(
    makeHealthyReport({ baselineRssKb: 100_000, peakSteadyRssKb: 120_500 }),
    { maxRssGrowthPct: 20, maxFdDelta: 64 },
  );
  assert.equal(result.ok, false);
  assert.match(result.failures.join(' '), /rssGrowthPct=20\.50%/);
});

test('evaluateSoakReport rejects post-drain and steady-state FD leaks', () => {
  const drainLeak = evaluateSoakReport(
    makeHealthyReport({ preSseFdCount: 28, postDrainFdCount: 95 }),
    { maxRssGrowthPct: 20, maxFdDelta: 64 },
  );
  assert.equal(drainLeak.ok, false);
  assert.match(drainLeak.failures.join(' '), /postDrainFdDelta=67/);

  const steadyLeak = evaluateSoakReport(
    makeHealthyReport({ baselineFdCount: 130, peakSteadyFdCount: 200 }),
    { maxRssGrowthPct: 20, maxFdDelta: 64 },
  );
  assert.equal(steadyLeak.ok, false);
  assert.match(steadyLeak.failures.join(' '), /steadyFdDelta=70/);
});

test('evaluateSoakReport rejects panics, HTTP 5xx, out-of-order, dropped events, and early exit', () => {
  const bad = evaluateSoakReport(
    makeHealthyReport({
      panics: 1,
      serverExitedEarly: true,
      cleanShutdown: false,
      http5xx: 3,
      outOfOrderEvents: 2,
      droppedEvents: 4,
    }),
  );
  assert.equal(bad.ok, false);
  const msg = bad.failures.join('\n');
  assert.match(msg, /panics=1/);
  assert.match(msg, /exited early/);
  assert.match(msg, /SIGTERM/);
  assert.match(msg, /http5xx=3/);
  assert.match(msg, /outOfOrderEvents=2/);
  assert.match(msg, /droppedEvents=4/);
});

test('parseCliArgs validates defaults, short-run clamping, custom flags, and bad input', () => {
  const defaults = parseCliArgs([], {});
  assert.equal(defaults.durationSec, DEFAULT_OPTIONS.durationSec);
  assert.equal(defaults.warmupSec, 10);
  assert.equal(defaults.sampleIntervalSec, 15);
  assert.equal(defaults.sseClients, 100);
  assert.equal(defaults.apiWorkers, 6);
  assert.equal(defaults.reconnectIntervalSec, 20);
  assert.equal(defaults.maxRssGrowthPct, 20);
  assert.equal(defaults.maxFdDelta, 64);

  // Short smoke duration clamps default warmup/sample interval automatically
  const shortRun = parseCliArgs(['--duration-sec', '15'], {});
  assert.equal(shortRun.durationSec, 15);
  assert.equal(shortRun.warmupSec, 3);
  assert.equal(shortRun.sampleIntervalSec, 3);

  // Custom explicit flags
  const custom = parseCliArgs(
    [
      '--duration-sec=60',
      '--warmup-sec',
      '5',
      '--sample-interval-sec',
      '4',
      '--sse-clients',
      '50',
      '--api-workers',
      '4',
      '--reconnect-interval-sec',
      '10',
      '--max-rss-growth-pct',
      '15',
      '--max-fd-delta',
      '32',
      '--database-url',
      'postgres://u:p@127.0.0.1:5436/custom',
      '--report-out',
      '/tmp/soak.json',
    ],
    {},
  );
  assert.equal(custom.durationSec, 60);
  assert.equal(custom.warmupSec, 5);
  assert.equal(custom.sampleIntervalSec, 4);
  assert.equal(custom.sseClients, 50);
  assert.equal(custom.apiWorkers, 4);
  assert.equal(custom.reconnectIntervalSec, 10);
  assert.equal(custom.maxRssGrowthPct, 15);
  assert.equal(custom.maxFdDelta, 32);
  assert.equal(custom.databaseUrl, 'postgres://u:p@127.0.0.1:5436/custom');
  assert.equal(custom.reportOut, '/tmp/soak.json');

  assert.throws(() => parseCliArgs(['--sse-clients', '0'], {}), /Invalid value/);
  assert.throws(() => parseCliArgs(['--duration-sec', 'abc'], {}), /Invalid value/);
  assert.throws(() => parseCliArgs(['--unknown-flag'], {}), /Unknown CLI argument/);
});

test('summarizeLatencies computes accurate percentiles', () => {
  const empty = summarizeLatencies([]);
  assert.equal(empty.count, 0);
  assert.equal(empty.p95Ms, 0);

  const vals = Array.from({ length: 100 }, (_, i) => i + 1);
  const summary = summarizeLatencies(vals);
  assert.equal(summary.count, 100);
  assert.equal(summary.minMs, 1);
  assert.equal(summary.p50Ms, 50);
  assert.equal(summary.p95Ms, 95);
  assert.equal(summary.p99Ms, 99);
  assert.equal(summary.maxMs, 100);
});
