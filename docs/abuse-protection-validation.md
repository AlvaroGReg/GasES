# Abuse protection validation

## 2026-12-31 — local automated checks

The API was built and tests were run sequentially against an isolated temporary
PostgreSQL 17 container with disposable in-memory data. The container was
stopped afterwards. No Railway requests or real email were sent.

1. **Creation limits:** passed `creation limits are shared, atomic, private,
   and expire`. Concurrent requests exercised IP and normalized-email limits,
   hashed keys, aggregate counts, retry timing, and expiry.
2. **Cancellation-link request limits:** passed `cancellation-request limits
   are shared and distinguish silent email suppression from IP rejection`.
   Concurrent requests used separate database pools and checked IP and email
   limits and hashed keys.
3. **Confirmation and cancellation limits:** passed `endpoint limits are
   shared, atomic, private, independent, and expire`. The test checked
   concurrent requests, independent endpoints and IPs, hashed keys, retry
   timing, and expiry.
4. **Privacy and generic responses:** the tests above checked hashed keys; the
   HTTP lifecycle test passed with simulated email and checked generic
   responses for a pending and an unknown address, and no mail to the unknown
   address. It does not cover every address state or throttled HTTP response.
   The lifecycle test initially failed because it read a confirmation token
   from the subsequent cancellation email. The test was corrected to capture
   the confirmation token before requesting cancellation, then passed.
5. **Unavailable database:** `endpoint limiter propagates unavailable shared
   state` passed against an unavailable local port. It establishes that the
   limiter propagates the failure; this test alone does not verify the HTTP
   503 response.
6. **HTTPS and headers:** all four `http-security.spec.ts` tests passed,
   covering local header parsing, invalid forwarded values, HTTPS enforcement,
   no-store and no-referrer headers, and malformed JSON. These tests do not
   establish the behavior of the actual Railway proxy or its logging.

## 2026-12-31 — Railway development ingress (point 7)

From an external client, a first test request returned 404 and the run was
stopped. A separate public health check returned 200, and a normal invalid
confirmation request returned 400. A subsequent sequence sent invalid
confirmations while varying supplied forwarding headers, including repeated
IP headers and HTTP/HTTPS protocol values. It returned 400 for 19 requests
followed by 429 on request 20, with `Retry-After: 3582` seconds. Together with
the preceding normal 400, this is consistent with the default 20-request
confirmation limit applying across the varied headers. The sequence stopped
immediately on 429.

This validates the observed public-ingress rate-limit behavior for this client
and deployment, not every possible proxy topology or the absence of sensitive
data from logs. The test temporarily consumed the client's confirmation limit;
no real email addresses or tokens were used. Application and Railway network
logging configuration was not inspected. See
[the proxy procedure](../apps/api/src/subscriptions/PROXY.md).
