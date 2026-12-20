/* Limits on uploaded files, shared by the form in the browser and the server that receives it. */

/**
 * Vercel refuses a request body over 4.5 MB before the app ever sees it, and
 * the form's other fields travel with the file, so the file itself gets 4 MB.
 * The form checks this before posting; the server checks it again.
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_UPLOAD_LABEL = "4 MB";

/** "5.3 MB" */
export const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`;

/** What to say about a file that is too big, or null when it is fine. */
export const tooBig = (bytes: number) =>
  bytes > MAX_UPLOAD_BYTES ? `That file is ${megabytes(bytes)}. The limit is ${MAX_UPLOAD_LABEL}; take the photo at a lower resolution or scan to PDF.` : null;

/**
 * Drawings posted with a form travel as text (a data URL). An incident report
 * carries a sketch and a signature in one request, so together they have to
 * stay well under the same 4.5 MB.
 */
export const MAX_SKETCH_CHARS = 2_500_000;
export const MAX_SIGNATURE_CHARS = 1_000_000;
