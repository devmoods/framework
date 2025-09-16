export class InvalidToken extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Invalid Token';
  }
}

export class PermissionDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Permission Denied';
  }
}
