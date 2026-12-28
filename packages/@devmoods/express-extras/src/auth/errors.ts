export class InvalidToken extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Invalid Token';
  }
}

/** The password is wrong, or the user has no password to log in with. */
export class InvalidPassword extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Invalid Password';
  }
}

export class PermissionDenied extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'Permission Denied';
  }
}
