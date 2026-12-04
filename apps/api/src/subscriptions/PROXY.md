# Subscription ingress boundary

Express does not trust forwarded headers globally. On Railway, subscription
requests use a single valid `X-Real-IP` and require `X-Forwarded-Proto: https`.
Railway's public HTTP edge supplies these headers; malformed or missing values
fail closed. Outside Railway, the direct connection is used, with the existing
local development exception.

Railway says its HTTP edge replaces client-supplied forwarding headers and
recommends `X-Real-IP` rather than a fixed `X-Forwarded-For` hop count. It does
not publish a stable, exclusive proxy address range or provide an authenticated
edge identity. Requests from services in the same Railway environment bypass
the public edge and can forge these headers. Therefore all services in that
environment must be trusted, and the API must not have a public TCP proxy.
The current environment also contains the web, worker and PostgreSQL services.
An external proxy in front of Railway may cause the rate limit to identify that
proxy instead of the end user. Revisit this boundary if the topology changes.

References: [Railway networking specifications](https://docs.railway.com/networking/public-networking/specs-and-limits)
and [Railway's proxy trust explanation](https://station.railway.com/questions/express-trust-proxy-1-can-railway-in-66578809).
Railway notes that networking specifications can change.

## Deployment verification

After deploying this change, verify the public HTTPS subscription route and
the rate limiter from an external client. In a controlled development window,
send invalid confirmation requests from one client, rotating forged
`X-Real-IP`, `X-Forwarded-For`, and `X-Forwarded-Proto` headers; they must share
the same rate-limit counter and eventually return 429. This temporarily consumes
that client's confirmation limit. Test duplicate and mixed-case headers too.
Do not use real email addresses or tokens, and do not print or record request
headers, bodies, IP addresses, or tokens. Inspect application and Railway
network logging configuration separately; a successful request alone cannot
prove that sensitive data is not logged. Do not enable real subscriptions
until these checks have passed.
