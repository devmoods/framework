# Client IP

`impress()` and `createExpressServer()` set `trust proxy` from the `trustProxy`
option. The default, `DEFAULT_TRUST_PROXY`, is `'loopback, uniquelocal'`. It
trusts loopback and private addresses, so `req.ip` is the first public address
in `X-Forwarded-For`, counted from the right.

When all addresses in `X-Forwarded-For` are trusted, `req.ip` is the first
one, from the left. A client with a trusted address, like one on the private
network, can write that one itself.

The router shares the getters for `req.ip`, `req.protocol`, `req.secure` and
`req.host` across requests. Each read uses that request's headers and socket.
If you call `app.setTrustProxy(option)` during a request, the new setting
applies to later requests.

For address and subnet rules, including the default, the router remembers
the last valid socket IP and whether it was trusted. It reuses that result
only for the same IP under the same rules. It still checks each hop it visits
in `X-Forwarded-For`. A custom trust function runs on every check.

## Behind Cloudflare and nginx

With Cloudflare and nginx on the same server, `req.ip` is the client address,
but only when:

- nginx sets `$remote_addr` to the client, with `set_real_ip_from` for the
  Cloudflare ranges and `real_ip_header CF-Connecting-IP`, when Cloudflare
  connects to nginx directly. Without it, nginx adds the Cloudflare edge, and
  `req.ip` is the edge.
- All traffic comes through Cloudflare. A firewall that only lets Cloudflare
  in does this. Clients that reach nginx or a load balancer directly can write
  `X-Forwarded-For` themselves.
- A load balancer on a private network in between runs in TCP mode. If it adds
  the Cloudflare edge to `X-Forwarded-For`, like in HTTP mode, or when nginx
  sets `$remote_addr` from PROXY protocol, `req.ip` is the Cloudflare edge.

## A proxy with a public address

Add its ranges:

```ts
const app = impress({
  trustProxy: `${DEFAULT_TRUST_PROXY}, 173.245.48.0/20`,
});
```

An IPv4 subnet works for IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`) too.
`::ffff:173.245.48.0/116` is the same as `173.245.48.0/20`.

A hop count works too, but only when no client can reach the app through fewer
proxies than that. Else clients can pick their own `req.ip`.

`trustProxy: true` trusts all of `X-Forwarded-For`. Clients can then pick their
own `req.ip`, and get past the [rate limiter](rate-limiting.md).
