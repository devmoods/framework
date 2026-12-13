/**
 * fate's client throws `FateRequestError`, but only the server package
 * exports the class, so the errors are read by their `code`.
 */
interface FateError {
  code: string;
  message: string;
}

const isFateError = (error: unknown): error is FateError =>
  error instanceof Error &&
  typeof (error as { code?: unknown }).code === 'string';

export function isLoggedOut(error: unknown) {
  return isFateError(error) && error.code === 'UNAUTHORIZED';
}

export function errorMessage(error: unknown) {
  if (isFateError(error)) {
    switch (error.code) {
      case 'UNAUTHORIZED':
        return 'Your login has run out. Log in again.';
      case 'INTERNAL_ERROR':
        return 'Something went wrong on the server. Try again.';
      default:
        return error.message;
    }
  }
  if (error instanceof TypeError) {
    return 'No contact with the server. Are you online?';
  }
  return 'Something went wrong. Try again.';
}

/**
 * `fate.mutations.*` gives `{ error }` for expected errors (a 404, a bad
 * input) and throws the rest. This throws both, for `useMutation`.
 */
export async function unwrap<T>(
  response: Promise<
    { error: Error; result: undefined } | { error: undefined; result: T }
  >,
): Promise<T> {
  const { error, result } = await response;
  if (error) {
    throw error;
  }
  return result as T;
}
