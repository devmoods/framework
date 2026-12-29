# Redis

`createRedis()` makes a new client each time. It uses `REDIS_URL` by default.
`@devmoods/express-extras` loads the `redis` package when it makes the first
client.

`connectRedis(redis)` connects the client. It gives up after `timeoutMs`
(default 5 seconds) with a `TimeoutError` like
`Redis did not connect in 5000 ms`. In an app, use
`resources.redis(redis)` to connect at start and close at shutdown (see
[Start, health and shutdown](app.md)).

## Timeouts

When Redis is connected but does not answer, a command waits for good, and so
does the request that sent it. Set `commandTimeoutMs` to reject it instead:

```typescript
const redis = createRedis({ commandTimeoutMs: 2000 });
```

- It also covers commands that wait to be sent while Redis is down, and clients
  from `redis.duplicate()`.
- A command that timed out may still have run in Redis.
- `redis.close()` and blocking commands like `BLPOP` do not time out.
- It is off by default.

## Closing

`redis.close()` waits for the commands that are sent, without a limit.
`closeRedis(redis, { timeoutMs })` closes the client, or destroys it when Redis
has not answered after `timeoutMs` (default 5 seconds). It resolves with
`false` when it had to destroy the client.

## Lua scripts

The [rate limiter](rate-limiting.md), `RedisTokenStorage` and
`RedisJobBackend` run Lua scripts with `EVALSHA`, so Redis does not get the
script each time. When Redis does not have it, for example after a restart,
they send it once with `EVAL`. Use `defineLuaScript(source)` and
`runLuaScript(redis, script, { keys, arguments })` to do the same for your own
scripts.
