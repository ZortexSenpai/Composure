/** An error whose message is meant for the person using the web UI. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const badRequest = (message) => new HttpError(400, message);
export const notFound = (message) => new HttpError(404, message);
export const conflict = (message) => new HttpError(409, message);
/** A backup needs a password that is not known. The web UI then asks for it. */
export const needsPassword = (message) => new HttpError(423, message);
