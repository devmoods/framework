export function stripIdentifier(tableName: string | undefined) {
  return (tableName ?? '').replace(/[^\w+]/g, '');
}

export function parseOrderBy(order: string | null | undefined) {
  if (!order) {
    return null;
  }
  const direction = order.at(0) === '-' ? 'DESC' : 'ASC';
  const column = order.at(0) === '-' ? order.slice(1) : order;
  return { direction, column };
}

export function queryParamToArray(
  queryParam: string | string[] | undefined,
): string[] {
  if (Array.isArray(queryParam)) {
    return queryParam.filter((value) => typeof value === 'string');
  }

  if (typeof queryParam === 'string') {
    return [queryParam];
  }

  return [];
}

export function counter() {
  const values: Record<string, number> = {};
  return {
    get: (key: string) => {
      if (!(key in values)) {
        values[key] = 0;
      }
      values[key]++;
      return values[key];
    },
  };
}
