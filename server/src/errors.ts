export class AppError extends Error {
  /** `extra`: more fields for the JSON body beside `error` and `message` (the guard report, say). */
  constructor(public status: number, public code: string, message: string, public extra?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
  }
}
