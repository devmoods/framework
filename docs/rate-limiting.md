# Rate limiting

```typescript
const registrationLimit = rateLimit(redis, {
  namespace: 'user-registration',
  max: 2,
  windowSizeInSeconds: 3600,
});
router.post('/users', registrationLimit, createUser);
```

## Options

- `namespace` is required. It must be stable and not empty. Use the same
  namespace, `max`, window and key function on all workers that share a quota,
  and different namespaces for policies that do not. Do not make namespaces
  random at start: each worker would then get its own allowance.
- `getKey(req)` gives the identity to count, like the ID of the logged-in user.
  The default is `req.ip` (see [Client IP](client-ip.md)).
- `max` and `windowSizeInSeconds` must be positive safe integers, and the window
  must also be safe in milliseconds. They default to 100 requests and 60
  seconds.

## How it works

It is a fixed window that starts at the first accepted request. One atomic Lua
script checks and uses the allowance, and keeps its expiry. It also repairs
counters that have lost their TTL. Rejected requests do not count, and do not
make the window longer. Like with all fixed windows, a client can use one
allowance just before the window ends, and another just after.

Responses have `X-RateLimit-Limit` and `X-RateLimit-Remaining`. Rejected
requests get `429` with `Retry-After` in seconds. Errors from Redis or from
`getKey` go to the error handler, and the request is not let through.

- Redis must allow `EVALSHA` and `EVAL` (see [Lua scripts](redis.md#lua-scripts)),
  and the `GET`, `PTTL`, `SET`, `PEXPIRE` and `INCR` commands of the script.
- Counters need Redis to keep its data. Eviction or data loss resets the
  allowances that are hit.

## Reset

- `registrationLimit.clear(key)` resets one identity in the namespace.
- `registrationLimit.clearAll()` resets only that namespace, with `SCAN` and
  `UNLINK`, and returns the number of keys it deleted. It is not atomic with
  requests that come during the scan. Stop the traffic if you need a full
  reset.

Clearing needs the `DEL`, `SCAN` and `UNLINK` commands.
