import assert from "node:assert/strict";
import { test } from "node:test";
import { readRemoteJson, remoteRetryMs, RemoteRequestError } from "./remote_http.ts";

test("Cloudflare HTML errors are condensed with status, request ID and retry delay", async () => {
  const response = new Response('<!DOCTYPE html><html><head><title>Worker exceeded resource limits | Cloudflare</title></head><body>BIG ERROR PAGE</body></html>', {
    status: 503, headers: {"content-type":"text/html", "cf-ray":"test-ray-OSL", "retry-after":"12"},
  });
  await assert.rejects(() => readRemoteJson(response), (e: unknown) => {
    assert.ok(e instanceof RemoteRequestError);
    assert.equal(e.status,503); assert.equal(e.retryAfterMs,12_000);
    assert.match(e.message,/Worker exceeded resource limits/);
    assert.match(e.message,/test-ray-OSL/);
    assert.doesNotMatch(e.message,/<html|BIG ERROR PAGE/);
    return true;
  });
});

test("malformed success and oversized responses are errors, and backoff honors Retry-After", async () => {
  await assert.rejects(() => readRemoteJson(new Response('<html>login</html>')),/invalid.*JSON response/);
  await assert.rejects(() => readRemoteJson(new Response('x'.repeat(100_000))),/oversized.*JSON response/);
  await assert.rejects(() => readRemoteJson(Response.json({error:"Database unavailable"},{status:500})),/HTTP 500: Database unavailable/);
  assert.deepEqual([1,2,3,4,5].map(n=>remoteRetryMs(3000,n)),[6000,12000,24000,48000,60000]);
  assert.equal(remoteRetryMs(3000,1,120_000),120_000);
});
