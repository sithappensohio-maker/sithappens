/* One video, sent in pieces (owner, 2026-11-28: clips need to be a few
 * minutes long, which is far more than one request may carry). */
import { clipProblem, clipUploadBase, formatBytes, uploadClip } from "./videoClipUpload";

jest.mock("./api", () => ({ api: { post: jest.fn(), put: jest.fn(), delete: jest.fn() } }));
const { api } = require("./api");

const MB = 1024 * 1024;
const BASE = "/portal/video-sessions/s-1/clip/uploads";

function fakeFile(size, type = "video/mp4", name = "barking.mp4") {
  return {
    name, type, size,
    slice: (a, b) => ({ size: b - a, from: a, to: b }),   // enough of a Blob for these tests
  };
}

beforeEach(() => {
  api.post.mockReset();
  api.put.mockReset();
  api.delete.mockReset();
  api.post.mockImplementation((url) => {
    if (url === BASE) return Promise.resolve({ data: { upload_id: "up1", chunk_bytes: 8 * MB } });
    if (url === `${BASE}/up1/finish`) return Promise.resolve({ data: { id: "s-1", has_clip: true } });
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  api.put.mockResolvedValue({ data: { ok: true } });
  api.delete.mockResolvedValue({ data: { ok: true } });
});

test("a video is sent as pieces of the size the server asks for, in order, then finished", async () => {
  const seen = [];
  const out = await uploadClip("s-1", fakeFile(20 * MB), { onProgress: (f) => seen.push(Math.round(f * 100)) });
  expect(out).toEqual({ id: "s-1", has_clip: true });
  expect(api.post.mock.calls[0]).toEqual([BASE, { filename: "barking.mp4", size_bytes: 20 * MB, mime: "video/mp4" }]);
  expect(api.put.mock.calls.map((c) => c[0])).toEqual([
    `${BASE}/up1/chunks/0`, `${BASE}/up1/chunks/${8 * MB}`, `${BASE}/up1/chunks/${16 * MB}`,
  ]);
  expect(api.put.mock.calls.map((c) => c[1].size)).toEqual([8 * MB, 8 * MB, 4 * MB]);   // the last piece is what is left
  expect(api.put.mock.calls[0][2].headers["Content-Type"]).toBe("application/octet-stream");
  expect(seen).toEqual([0, 40, 80, 100]);
  expect(api.post.mock.calls[1][0]).toBe(`${BASE}/up1/finish`);
  expect(api.delete).not.toHaveBeenCalled();
});

test("a piece that fails on a bad connection is sent again on its own", async () => {
  let failures = 2;
  api.put.mockImplementation((url) => {
    if (url.endsWith("/chunks/0") && failures-- > 0) return Promise.reject({ message: "Network Error" });
    return Promise.resolve({ data: { ok: true } });
  });
  await uploadClip("s-1", fakeFile(10 * MB), { retryDelayMs: 0 });
  expect(api.put.mock.calls.filter((c) => c[0].endsWith("/chunks/0"))).toHaveLength(3);
  expect(api.put.mock.calls.filter((c) => c[0].endsWith(`/chunks/${8 * MB}`))).toHaveLength(1);
});

test("when the server says no, it stops at once and leaves nothing half-sent", async () => {
  api.put.mockRejectedValue({ response: { status: 409, data: { detail: "This video session changed." } } });
  await expect(uploadClip("s-1", fakeFile(10 * MB), { retryDelayMs: 0 })).rejects.toMatchObject({ response: { status: 409 } });
  expect(api.put).toHaveBeenCalledTimes(1);                       // no pointless retries
  expect(api.delete.mock.calls).toEqual([[`${BASE}/up1`]]);       // the unfinished upload is thrown away
  expect(api.post.mock.calls.some((c) => c[0].endsWith("/finish"))).toBe(false);
});

test("a connection that never comes back gives up after a few tries", async () => {
  api.put.mockRejectedValue({ message: "Network Error" });
  await expect(uploadClip("s-1", fakeFile(3 * MB), { retryDelayMs: 0 })).rejects.toBeTruthy();
  expect(api.put).toHaveBeenCalledTimes(4);
  expect(api.delete).toHaveBeenCalledTimes(1);
});

test("the client can stop an upload part-way", async () => {
  let stop = false;
  api.put.mockImplementation(() => { stop = true; return Promise.resolve({ data: { ok: true } }); });
  await expect(uploadClip("s-1", fakeFile(30 * MB), { shouldStop: () => stop })).rejects.toMatchObject({ name: "ClipUploadStopped" });
  expect(api.put).toHaveBeenCalledTimes(1);
  expect(api.delete.mock.calls).toEqual([[`${BASE}/up1`]]);
});

test("a file that can't be sent is explained before anything is uploaded", () => {
  const GB = 1024 * MB;
  expect(clipProblem(fakeFile(300 * MB), GB)).toBe("");
  expect(clipProblem(fakeFile(300 * MB, "video/quicktime"), GB)).toBe("");
  expect(clipProblem(null, GB)).toMatch(/pick a video/);
  expect(clipProblem(fakeFile(5, "application/pdf"), GB)).toMatch(/pick a video file/);
  expect(clipProblem(fakeFile(5, "video/x-msvideo"), GB)).toMatch(/MP4 or MOV/);
  expect(clipProblem(fakeFile(0), GB)).toMatch(/empty/);
  expect(clipProblem(fakeFile(1.5 * GB), GB)).toMatch(/1\.5 GB.*most we can take is 1\.0 GB/);
  expect(formatBytes(250 * MB)).toBe("250 MB");
});

test("a clip can be sent for a question as well as for a session", async () => {
  expect(clipUploadBase("session", "s-1")).toBe(BASE);
  const qBase = clipUploadBase("question", "q-9");
  expect(qBase).toBe("/portal/video-questions/q-9/clip/uploads");
  api.post.mockImplementation((url) => {
    if (url === qBase) return Promise.resolve({ data: { upload_id: "up2", chunk_bytes: 8 * MB } });
    if (url === `${qBase}/up2/finish`) return Promise.resolve({ data: { id: "q-9", has_clip: true } });
    return Promise.reject(new Error(`unexpected ${url}`));
  });
  await uploadClip(qBase, fakeFile(9 * MB));
  expect(api.put.mock.calls.map((c) => c[0])).toEqual([`${qBase}/up2/chunks/0`, `${qBase}/up2/chunks/${8 * MB}`]);
});
