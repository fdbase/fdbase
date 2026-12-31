import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createMcpFixtureServer, formatSummary } from './check-connectors.mjs';

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) };
}

describe('createMcpFixtureServer', () => {
  let fixture;

  before(async () => {
    fixture = await createMcpFixtureServer();
  });

  after(async () => {
    if (fixture) await fixture.close();
  });

  it('handles initialize, tools/list, and tools/call with accurate hit counting', async () => {
    fixture.setFailMode(false);
    fixture.resetHitCount();
    assert.equal(fixture.getHitCount(), 0);

    const init = await postJson(fixture.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {} },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.jsonrpc, '2.0');
    assert.equal(init.json.id, 1);
    assert.equal(init.json.result.serverInfo.name, 'check-connectors-fixture');
    assert.equal(fixture.getHitCount(), 1);

    const list = await postJson(fixture.url, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    assert.equal(list.status, 200);
    assert.equal(list.json.result.tools.length, 1);
    assert.equal(list.json.result.tools[0].name, 'connector_ping');
    assert.equal(fixture.getHitCount(), 2);

    const call = await postJson(fixture.url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'connector_ping',
        arguments: { message: 'unit-test-echo' },
      },
    });
    assert.equal(call.status, 200);
    assert.equal(call.json.result.isError, false);
    const echoed = JSON.parse(call.json.result.content[0].text);
    assert.equal(echoed.pong, true);
    assert.deepEqual(echoed.echo, { message: 'unit-test-echo' });
    assert.equal(fixture.getHitCount(), 3);
  });

  it('returns HTTP 500 when setFailMode(true) is enabled and still tracks hits', async () => {
    const beforeHits = fixture.getHitCount();
    fixture.setFailMode(true);
    assert.equal(fixture.getFailMode(), true);

    const res = await postJson(fixture.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'connector_ping', arguments: {} },
    });
    assert.equal(res.status, 500);
    assert.ok(res.json.error);
    assert.equal(fixture.getHitCount(), beforeHits + 1);

    fixture.setFailMode(false);
    assert.equal(fixture.getFailMode(), false);
  });
});

describe('formatSummary', () => {
  it('formats PASS summary cleanly with 1-decimal seconds', () => {
    const line = formatSummary({ passed: 5, total: 5, durationMs: 2450 });
    assert.equal(line, 'check-connectors: PASS (5/5 checks passed in 2.5s)');
  });

  it('formats FAIL summary with diagnostic message', () => {
    const line = formatSummary({
      passed: 3,
      total: 5,
      durationMs: 1230,
      ok: false,
      error: 'circuit breaker did not open',
    });
    assert.equal(
      line,
      'check-connectors: FAIL (3/5 checks passed in 1.2s) — circuit breaker did not open',
    );
  });
});
