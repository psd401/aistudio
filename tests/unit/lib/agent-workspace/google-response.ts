import { Readable } from "node:stream"

/**
 * An answer from Google whose body streams bytes, as a real one does. The
 * Response in jest.setup.js only hands back the string it was given.
 */
export function googleResponse(body: string, contentType: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "Content-Type": contentType }),
    body: Readable.from(body ? [Buffer.from(body)] : []),
  } as unknown as Response
}
