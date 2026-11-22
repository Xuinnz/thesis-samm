'use strict';
/** node demo/test/record_test.js -- a dead server must not look faster, or error-free. */
const assert = require('assert');
const { requestCounters, successfulRate } = require('../k6rest');
const { buildSample } = require('../record-run');

let n = 0;
const test = (name, fn) => { fn(); n += 1; console.log(`  ok ${name}`); };
const rest = (count, rate) => ({ data: [
  { id: 'http_reqs', attributes: { sample: { count, rate: 0 } } },
  ...(rate === undefined ? [] : [{ id: 'http_req_failed', attributes: { sample: { rate } } }]),
] });
const cg = { current: 900 * 1048576, peak: 950 * 1048576, limit: 1024 * 1048576, oomKills: 0, cpuUsec: 0, throttled: 0, faults: 0 };
const at = (tm, k6, prev, up = true, window = null) => buildSample({ t: tm, tm, name: 'x', cg: up ? cg : null, k6, window, prev });

test('live Rate metrics use "rate" (reading "value" gave 0 % failed)', () => {
  assert.strictEqual(requestCounters(rest(1000, 0.196)).failedPct, 19.6);
});
test('the summary-export shape also works', () => {
  const p = rest(100, 0); p.data[1].attributes.sample = { value: 0.5 };
  assert.strictEqual(requestCounters(p).failed, 50);
});
test('no failure metric means none failed', () => assert.strictEqual(requestCounters(rest(10)).succeeded, 10));
test('no requests yet means null', () => assert.strictEqual(requestCounters({ data: [] }), null));
test('throughput before a death is the request rate', () => {
  const a = at(1000, rest(6920, 0));
  assert.strictEqual(at(2000, rest(7612, 0), a.prev).data.rps, 692);
});
test('after a death throughput is 0, though 947 req/s are still sent', () => {
  const a = at(1000, rest(7612, 0));
  const b = at(2000, rest(8559, 947 / 8559), a.prev, false).data;
  assert.strictEqual(b.rps, 0);
  assert.strictEqual(b.failed_per_sec, 947);
});
test('the first requests are a rate', () => {
  const a = at(1000, { data: [] });
  assert.strictEqual(at(2000, rest(500, 0), a.prev).data.rps, 500);
});
test('a missed poll does not become a spike', () => {
  const a = at(1000, rest(100000, 0));
  const b = at(2000, null, a.prev);
  assert.ok(at(3000, rest(101000, 0), b.prev).data.rps <= 1000);
});
test('a dead server has no latency', () => {
  assert.strictEqual(at(1000, rest(10, 0), null, false, { e2e_p95: 2, alloc_p95: 1 }).data.alloc_p95_roll, null);
});
test('summary throughput leaves failures out', () => assert.strictEqual(successfulRate(1000, 0.25), 750));
console.log(`${n} passed`);
