import { requestContext, useRequestCounter } from '../context.js';

test('useRequestCounter', () => {
  requestContext.run(new Map(), () => {
    let counter = useRequestCounter('numQueries');
    expect(counter.value).toEqual(0);
    counter.increase();

    counter = useRequestCounter('numQueries');
    expect(counter.value).toEqual(1);
  });
});
