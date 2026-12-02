export class AvatarError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "AvatarError";
  }
}
