import {
  ANONYMOUS_SESSION_KEY,
  requestContext,
  setRequestContext,
  useAnonymousSession,
  useRequestCounter,
  useRequestId,
} from '../context.js';

test('useRequestCounter', () => {
  requestContext.run(new Map(), () => {
    let counter = useRequestCounter('numQueries');
    expect(counter.value).toEqual(0);
    counter.increase();
    counter.increase();

    counter = useRequestCounter('numQueries');
    expect(counter.value).toEqual(2);
  });
});

test('useRequestId', () => {
  requestContext.run(new Map(), () => {
    setRequestContext('requestId', '123');
    expect(useRequestId()).toEqual('123');
  });
});

test('useAnonymousSession', () => {
  requestContext.run(new Map(), () => {
    setRequestContext(ANONYMOUS_SESSION_KEY, '123');
    expect(useAnonymousSession()).toEqual('123');
  });
});
