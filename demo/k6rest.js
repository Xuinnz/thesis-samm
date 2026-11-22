'use strict';
/**
 * Request counters from k6's REST API (/v1/metrics).
 *
 * Two things here are easy to get wrong, and both made a dead server look
 * healthy in the demo until 2026-11-22:
 *
 *   - a Rate metric's live sample is {"rate": x}. {"value": x} is the shape in
 *     --summary-export only, so reading `value` live always gave 0 % failed;
 *   - http_reqs counts failed requests too. A killed server refuses connections
 *     instantly, so "throughput" ROSE after the OOM kill (692 -> 947 req/s).
 */

function k6Metric(payload, id) {
  if (!payload || !Array.isArray(payload.data)) return null;
  const m = payload.data.find((x) => x.id === id);
  return m && m.attributes ? m.attributes.sample : null;
}

/** { sent, succeeded, failed, failedPct }, cumulative; null before the first request. */
function requestCounters(payload) {
  const reqs = k6Metric(payload, 'http_reqs');
  if (!reqs || reqs.count === undefined) return null;
  const sample = k6Metric(payload, 'http_req_failed');
  const share = sample ? (sample.rate ?? sample.value ?? 0) : 0;
  const failed = Math.round(reqs.count * share);
  return { sent: reqs.count, succeeded: reqs.count - failed, failed, failedPct: +(100 * share).toFixed(2) };
}

/** Successful requests per second from an end-of-test summary's rate and failed share. */
function successfulRate(sentPerSec, failedShare) {
  return sentPerSec === null || sentPerSec === undefined ? null : sentPerSec * (1 - (failedShare || 0));
}

module.exports = { k6Metric, requestCounters, successfulRate };
