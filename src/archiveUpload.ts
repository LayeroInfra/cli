// A stalled PUT can complete after the caller has given up. Each attempt owns
// a different S3 key. Only the winning session can be handed to /start.
type Signed = { upload_url: string; source_archive_key: string };

export class UploadRejected extends Error {}

function directURL(upload: Signed): string | null {
  const match = /^https:\/\/s3\.layero\.ru\/layero-artifacts\/(cli-uploads\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/[0-9a-f]{32}\.tgz)\?/.exec(upload.upload_url);
  if (!match || match[1] !== upload.source_archive_key) return null;
  // Do not reserialize the signed query. Edge restores the signed Host.
  return upload.upload_url.replace("https://s3.layero.ru/", "https://entry-ru6.layero.dev/");
}

export async function uploadWithFallback<T extends Signed>(
  first: T,
  bytes: number,
  fresh: (signal: AbortSignal) => Promise<T>,
  put: (upload: T, signal: AbortSignal) => Promise<void>,
  cancel?: AbortSignal,
): Promise<T> {
  cancel?.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(cancel?.reason);
  cancel?.addEventListener("abort", abort, { once: true });
  const { signal } = controller;
  const deadline = setTimeout(() => controller.abort(new DOMException("Upload timeout", "TimeoutError")), 540_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!directURL(first)) {
      await put(first, signal);
      return first;
    }
    // A slow but healthy primary can still win if the direct route is unavailable.
    let wake!: () => void;
    const slow = new Promise<void>((resolve) => {
      wake = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
      timer = setTimeout(resolve, Math.min(180_000, 45_000 + Math.ceil(bytes / 1048576) * 1000));
    });
    const primary = put(first, signal).then(() => first);
    const reserve = async () => {
      await slow;
      signal.throwIfAborted();
      const next = await fresh(signal);
      signal.throwIfAborted();
      const url = directURL(next);
      if (!url || next.source_archive_key === first.source_archive_key) throw new Error("Invalid upload destination");
      await put({ ...next, upload_url: url }, signal);
      return next;
    };
    const race = Promise.any([primary, reserve()]);
    primary.catch((error) => {
      if (error instanceof UploadRejected) controller.abort(error);
      else wake();
    });
    try {
      const winner = await race;
      signal.throwIfAborted();
      return winner;
    } catch (error) {
      signal.throwIfAborted();
      throw error instanceof AggregateError ? error.errors[0] : error;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    cancel?.removeEventListener("abort", abort);
    controller.abort();
  }
}
