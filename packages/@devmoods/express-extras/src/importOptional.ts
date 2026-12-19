/**
 * Loads a package that is an optional peer dependency. Throws an error that
 * says what to install when the package is missing.
 *
 * `dev: false` for a package that runs in production, so the error does not
 * say to add it with `-D`.
 */
export async function importOptional<T>(
  name: string,
  load: () => Promise<T>,
  usedFor: string,
  { dev = true }: { dev?: boolean } = {},
): Promise<T> {
  try {
    return await load();
  } catch (error: any) {
    // Only when the package itself is missing. A missing file or dependency
    // inside an installed package has the name in the message too.
    if (
      error?.code === 'ERR_MODULE_NOT_FOUND' &&
      String(error.message).startsWith(`Cannot find package '${name}'`)
    ) {
      throw new Error(
        `${usedFor} needs the package "${name}", but it is not installed. ` +
          `Add it to your app: pnpm add ${dev ? '-D ' : ''}${name}`,
        { cause: error },
      );
    }
    throw error;
  }
}
