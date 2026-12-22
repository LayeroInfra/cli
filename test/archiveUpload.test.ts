import { afterEach, expect, it, vi } from "vitest";
import { uploadWithFallback, UploadRejected } from "../src/archiveUpload.js";

function upload(n: number) {
  const key = "cli-uploads/12345678-1234-1234-1234-123456789abc/" + String(n).padStart(32, "0") + ".tgz";
  return { session_id: String(n), source_archive_key: key, upload_url: "https://s3.layero.ru/layero-artifacts/" + key + "?signed=a%2Bb%3D" };
}

afterEach(() => { vi.useRealTimers(); });

it("normal success does not create another session", async () => {
  const fresh = vi.fn();
  expect(await uploadWithFallback(upload(1), 0, fresh, async () => {})).toEqual(upload(1));
  expect(fresh).not.toHaveBeenCalled();
});

it("a lost response starts only the fresh session and cancels the stalled PUT", async () => {
  vi.useFakeTimers();
  const start = vi.fn();
  const calls: string[] = [];
  let stopped = false;
  const result = uploadWithFallback(upload(1), 7603603, async () => upload(2), async (attempt, signal) => {
    calls.push(attempt.upload_url);
    if (attempt.session_id === "1") {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => { stopped = true; resolve(); }));
    }
  }).then(winner => start(winner.session_id));
  await vi.advanceTimersByTimeAsync(52000);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  expect(calls).toEqual([upload(1).upload_url, upload(2).upload_url.replace("s3.layero.ru", "entry-ru6.layero.dev")]);
  expect(start.mock.calls).toEqual([["2"]]);
  expect(stopped).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("an unavailable direct path leaves the primary running", async () => {
  vi.useFakeTimers();
  const result = uploadWithFallback(upload(1), 10, async () => upload(2), async a => {
    if (a.session_id === "2") throw new Error("offline");
    await new Promise(resolve => setTimeout(resolve, 60000));
  });
  await vi.advanceTimersByTimeAsync(61000);
  expect(await result).toEqual(upload(1));
});

it("does not resend a rejected upload or redirect other hosts", async () => {
  const fresh = vi.fn();
  const reject = async () => { throw new UploadRejected("403"); };
  await expect(uploadWithFallback(upload(1), 12, fresh, reject)).rejects.toThrow("403");
  await expect(uploadWithFallback({...upload(1),upload_url:"https://other.invalid"}, 12, fresh, reject)).rejects.toThrow("403");
  expect(fresh).not.toHaveBeenCalled();
});

it("a second PUT cannot overwrite the first key", async () => {
  const put = vi.fn(async () => { throw new Error("lost"); });
  await expect(uploadWithFallback(upload(1), 10, async () => upload(1), put)).rejects.toThrow("lost");
  expect(put).toHaveBeenCalledTimes(1);
});

it("explicit cancellation never retries", async () => {
  const fresh = vi.fn(), cancel = new AbortController();
  const result = uploadWithFallback(upload(1), 5, fresh, async () => {
    cancel.abort();
    cancel.signal.throwIfAborted();
  }, cancel.signal);
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(fresh).not.toHaveBeenCalled();
});
