export type PathToken =
  | { type: 'text'; value: string }
  | { type: 'param'; name: string }
  | { type: 'wildcard'; name: string }
  | { type: 'group'; tokens: PathToken[] };

// :name, :"name" and the *name or *"name" wildcard. A name is read like
// Express 5 (path-to-regexp), also with letters outside ASCII.
const paramNamePattern =
  /([:*])(?:"([^"]*)"|([$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*))/uy;

/**
 * Parse an Express 5 path pattern into tokens.
 * Optional `{...}` sections become `group` tokens.
 */
export function parsePath(path: string): PathToken[] {
  let index = 0;

  const parse = (inGroup: boolean): PathToken[] => {
    const tokens: PathToken[] = [];
    let text = '';
    const flush = () => {
      if (text) {
        tokens.push({ type: 'text', value: text });
        text = '';
      }
    };

    while (index < path.length) {
      const char = path[index];
      if (char === '\\') {
        text += path.slice(index + 1, index + 2);
        index += 2;
        continue;
      }
      if (char === '{') {
        index++;
        flush();
        tokens.push({ type: 'group', tokens: parse(true) });
        continue;
      }
      if (char === '}' && inGroup) {
        index++;
        break;
      }
      paramNamePattern.lastIndex = index;
      const match = paramNamePattern.exec(path);
      if (!match) {
        text += char;
        index++;
        continue;
      }
      index = paramNamePattern.lastIndex;
      flush();
      const marker = match[1];
      const name = match[2] ?? match[3];
      tokens.push(
        marker === '*' ? { type: 'wildcard', name } : { type: 'param', name },
      );
    }

    flush();
    return tokens;
  };

  return parse(false);
}

export type FlatPathToken =
  | { type: 'text'; value: string }
  | { type: 'param'; name: string }
  | { type: 'wildcard'; name: string };

export const MAX_PATH_VARIANTS = 1024;

/**
 * Expand optional `{...}` groups into every concrete token sequence.
 * E.g. `/health{/:type}` -> `['/health', '/health/:type']`.
 */
export function expandPathTokens(
  tokens: PathToken[],
  path?: string,
): FlatPathToken[][] {
  return tokens.reduce<FlatPathToken[][]>(
    (variants, token) => {
      if (token.type === 'group') {
        const groupVariants = expandPathTokens(token.tokens, path);
        if (variants.length * (1 + groupVariants.length) > MAX_PATH_VARIANTS) {
          const label = path ? `Path "${path}"` : 'Path';
          throw new RangeError(
            `${label} expands to more than ${MAX_PATH_VARIANTS} variants`,
          );
        }
        return variants.flatMap((variant) => [
          variant,
          ...groupVariants.map((part) => [...variant, ...part]),
        ]);
      }
      return variants.map((variant) => [...variant, token]);
    },
    [[]],
  );
}
