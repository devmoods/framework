# Cache

`createCache(adapter)` takes a `createMemoryCacheAdapter()` or a
`createRedisCacheAdapter(redis)`. `cache.wrap(key, options, fn)` and
`cache.decorate(options, fn)` call `fn` on a miss, and store the result.

```ts
const cache = createCache(createRedisCacheAdapter(redis));

const regions = () =>
  cache.wrap('cabins:regions', { expiresMs: 60_000 }, () => listRegions());
```

Misses on the same key share one call to `fn` while it runs. So a hot entry
that expires under load runs `fn` once per process, not once per request.

- All callers that wait get the same value, or the same error.
- Errors are not cached.
- Do not change the value, since callers share it.
- `cache.set(key)` and `cache.clear(key)` make later calls skip a running `fn`,
  and its result is not stored.
- Calls in other processes do not share it.
- Give `fn` a timeout. While it runs, all calls for the key wait on it.

## Keys for decorated functions

Given `const load = cache.decorate({ key: 'page' }, fn)`, both `load(...args)`
and `load.clear(...args)` use `'page-' + cache.hashKey(args)`.
The JSON replacer sorts the keys of plain objects, including nested ones.
When all arguments are strings, numbers, booleans, `null` or `undefined`, the
decorator can write the same JSON without the replacer.

## Limit the memory cache

`createMemoryCacheAdapter({ maxSize: 1000 })` keeps at most 1,000 entries.
When a write puts it over the limit, it evicts the least recently used entry.
Reads and writes both count as use. The cache tracks the next entry to evict
so it can remove it without scanning the keys. Without `maxSize`, there is no
limit on the entry count.

Reading an expired entry removes it and returns a miss. Before storing a
value, the memory cache also removes up to two expired entries, starting
with the least recently used. This cleanup stops at the first live entry.
A key with no expiry can therefore keep expired entries behind it in
memory. Set `maxSize` to bound the count even in that case.
