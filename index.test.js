import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Videas, verifyWebhook } from "./index.js";

const LOST = null;

/** A local stand-in for Videas: each API call takes the next answer, and /up takes a file as the docs describe. */
async function videas(answers, run, { maxPut = 100, faults = [] } = {}) {
  const calls = [];
  const file = { parts: [], sent: [] };
  const stored = () => Buffer.concat(file.parts);
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const bytes = Buffer.concat(parts);
    if (req.url === "/up") {
      file.sent.push(`${req.method} ${req.headers["upload-offset"] ?? ""}`.trim());
      assert.equal(req.headers["x-upload-token"], "tok");
      assert.equal(req.headers.authorization, undefined); // the key never goes to this address
      if (req.method === "HEAD") return res.writeHead(200, { "upload-offset": stored().length }).end();
      const fault = faults.shift();
      if (fault === "before") return req.socket.destroy();
      if (req.method === "PATCH" && Number(req.headers["upload-offset"]) !== stored().length) return res.writeHead(409).end();
      file.parts.push(fault === "half" ? bytes.subarray(0, bytes.length >> 1) : fault === "corrupt" ? Buffer.alloc(bytes.length) : bytes);
      if (fault === "after" || fault === "half") return req.socket.destroy();
      return res.writeHead(204, { "upload-offset": stored().length, "x-checksum-sha256": createHash("sha256").update(stored()).digest("hex") }).end();
    }
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: bytes.length && req.headers["content-type"] === "application/json" ? JSON.parse(bytes) : bytes });
    const answer = answers.shift();
    if (!answer) return req.socket.destroy();
    const [status, content, headers] = answer;
    const body = content?.upload_url ? { ...content, upload_url: `http://${req.headers.host}/up`, max_put_bytes: maxPut } : content;
    res.writeHead(status, headers).end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    await run(new Videas({ apiKey: "vk_test", baseUrl: `http://127.0.0.1:${server.address().port}`, retryDelay: 1 }), { calls, file, stored });
  } finally {
    server.close();
  }
}
const upload = [201, { asset_id: "a1", upload_url: "x", upload_token: "tok" }];
const bytes = Buffer.from(Array.from({ length: 250 }, (_, i) => i));
const details = { workspace_id: "w1", filename: "a.mp4" };
const now = () => new Date().toISOString();

test("a small file goes in one PUT", () =>
  videas([upload], async (client, { calls, file, stored }) => {
    assert.equal(await client.addFile(bytes.subarray(0, 80), details), "a1");
    assert.deepEqual(file.sent, ["PUT"]);
    assert.deepEqual(stored(), bytes.subarray(0, 80));
    assert.equal(calls[0].body.size_bytes, 80);
    assert.match(calls[0].body.external_ref, /^[\w-]{36}$/);
    assert.equal(calls[0].headers.authorization, "Bearer vk_test");
  }));

test("a PUT that got through without an answer is not sent again", () =>
  videas([upload], async (client, { file, stored }) => {
    await client.addFile(bytes.subarray(0, 80), details);
    assert.deepEqual(file.sent, ["PUT", "HEAD"]);
    assert.equal(stored().length, 80);
  }, { faults: ["after"] }));

test("a large file from disk goes in parts and goes on where it stopped", async () => {
  const folder = await mkdtemp(join(tmpdir(), "videas-"));
  try {
    await writeFile(join(folder, "lecture.mp4"), bytes);
    await videas([upload], async (client, { calls, file, stored }) => {
      assert.equal(await client.addFile(join(folder, "lecture.mp4"), { workspace_id: "w1" }), "a1");
      assert.equal(calls[0].body.filename, "lecture.mp4");
      assert.deepEqual(file.sent, ["PATCH 0", "HEAD", "PATCH 50", "PATCH 100", "HEAD", "PATCH 100", "PATCH 200"]);
      assert.deepEqual(stored(), bytes);
    }, { faults: ["half", undefined, "before"] });
  } finally {
    await rm(folder, { recursive: true });
  }
});

test("a file that is stored wrongly is an error, not a success", () =>
  videas([upload], (client) => assert.rejects(client.addFile(bytes.subarray(0, 80), details), { code: "checksum", assetId: "a1" }), { faults: ["corrupt"] }));

test("an upload that keeps failing says which asset it left", () =>
  videas([upload], (client) => assert.rejects(client.addFile(bytes.subarray(0, 80), details), { code: "no_answer", assetId: "a1" }), { faults: Array(9).fill("before") }));

test("addFromLink finds the asset of a lost answer instead of making a second one", () => {
  const old = { id: "old", created_at: "2020-01-01T00:00:00Z" };
  return videas([LOST, [200, { data: [old], next: null }], [200, { data: [old, { id: "a7", created_at: now() }], next: null }]], async (client, { calls }) => {
    assert.equal(await client.addFromLink({ workspace_id: "w1", source_url: "https://example.com/a.mp4", external_ref: "lesson 1" }), "a7");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["POST /v1/uploads", "GET /v1/assets?external_ref=lesson+1", "GET /v1/assets?external_ref=lesson+1"]);
  });
});

test("addHostedVideo is sent again only when nothing was made", () => {
  const none = [200, { data: [], next: null }];
  return videas([[502, { code: "upstream_error", message: "x" }], none, none, none, [201, { id: "a8" }]], async (client, { calls }) => {
    assert.equal(await client.addHostedVideo({ workspace_id: "w1", third_party_url: "https://youtu.be/x" }), "a8");
    assert.equal(calls[0].body.external_ref, calls[4].body.external_ref);
  });
});

test("a key that may not look the asset up gets the error, and nothing is repeated", () =>
  videas([LOST, [403, { code: "forbidden", message: "no" }]], async (client, { calls }) => {
    await assert.rejects(client.addHostedVideo({ workspace_id: "w1", third_party_url: "https://youtu.be/x", external_ref: "r1" }), { code: "no_answer", unsure: true, externalRef: "r1" });
    assert.equal(calls.length, 2);
  }));

test("lists go on over an empty page, and filters are sent the way Videas reads them", () =>
  videas([[200, { data: [{ id: 1 }], next: "c1" }], [200, { data: [], next: "c2" }], [200, { data: [{ id: 2 }], next: null }], [200, { data: [], next: null }]], async (client, { calls }) => {
    const ids = [];
    for await (const { id } of client.all("/v1/assets", { query: { type: ["video", "audio"] } })) ids.push(id);
    assert.deepEqual(ids, [1, 2]);
    assert.deepEqual(calls.map((c) => c.url), ["/v1/assets?type=video%2Caudio", "/v1/assets?type=video%2Caudio&after=c1", "/v1/assets?type=video%2Caudio&after=c2"]);
    for await (const _ of client.all("/v1/collections", { query: { tag: ["a", "b"] } }));
    assert.equal(calls[3].url, "/v1/collections?tag=a&tag=b");
  }));

test("only calls that are safe to repeat are repeated", () =>
  videas([LOST, [200, { id: "e" }], [503, "busy"], [429, { code: "rate_limited", message: "x" }, { "retry-after": "0" }], [201, { id: "f" }], [204, ""]], async (client, { calls }) => {
    assert.deepEqual(await client.post("/v1/assets/{asset_id}/embed", { params: { asset_id: "a" } }), { id: "e" });
    await assert.rejects(client.post("/v1/folders", { body: { workspace_id: "w", name: "n" } }), { status: 503, unsure: true });
    assert.deepEqual(await client.post("/v1/folders", { body: { workspace_id: "w", name: "n" } }), { id: "f" });
    assert.equal(await client.delete("/v1/uploads/{upload_id}", { params: { upload_id: "../x" } }), undefined);
    assert.equal(calls.length, 6);
    assert.equal(calls[5].url, "/v1/uploads/..%2Fx");
  }));

test("a refusal keeps Videas's code, reason and request id, and a picture goes as it is", () =>
  videas([[409, { code: "conflict", message: "Already there", reason: "exists", request_id: "r" }], [200, { id: "a" }]], async (client, { calls }) => {
    await assert.rejects(client.delete("/v1/assets/{asset_id}", { params: { asset_id: "a" } }), { status: 409, code: "conflict", reason: "exists", requestId: "r", message: "Already there" });
    await client.put("/v1/assets/{asset_id}/thumbnail", { params: { asset_id: "a" }, body: bytes, contentType: "image/png" });
    assert.equal(calls[1].headers["content-type"], "image/png");
    assert.deepEqual(calls[1].body, bytes);
  }));

test("a key that cannot be sent is refused without being shown", () => {
  for (const apiKey of ["secret\nkey", "secret ", "secrét"]) assert.throws(() => new Videas({ apiKey }), (error) => error instanceof TypeError && !/secr/.test(error.message));
  assert.throws(() => new Videas({}), TypeError);
});

test("verifyWebhook gives the signature in Videas's docs", () => {
  // The example from https://videas.com/en/developers/docs/webhooks/verify-signatures/
  // Bytes 0 to 31, built here so secret scanners do not take this sample for a real key.
  const secret = `whsec_${Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64")}`;
  const body = '{"id":"0193b0c4-7d9a-7c3e-9a51-2f6b8c1d0e4f","type":"asset.ready","timestamp":"2026-12-13T10:42:07.512Z","data":{"asset_id":"0193a9e1-0000-7000-8000-000000000001"}}';
  const headers = { "webhook-id": "0193b0c4-7d9a-7c3e-9a51-2f6b8c1d0e4f", "webhook-timestamp": "1797158527", "webhook-signature": "v1,3LWNqDH06gXBGH4HPlPX26sM3ck/vyGc/ZViSFnFiXg=" };
  const at = { now: 1797158527_000 };
  assert.equal(verifyWebhook(body, headers, secret, at).data.asset_id, "0193a9e1-0000-7000-8000-000000000001");
  assert.equal(verifyWebhook(Buffer.from(body), new Headers({ ...headers, "webhook-signature": `v1,old ${headers["webhook-signature"]}` }), secret, at).type, "asset.ready");
  assert.throws(() => verifyWebhook(body + " ", headers, secret, at), { code: "invalid_signature" });
  assert.throws(() => verifyWebhook(body, {}, secret, at), { code: "invalid_signature" });
  assert.throws(() => verifyWebhook(body, headers, secret), { code: "too_old" });
});

test("the real API refuses a made-up key", { skip: !process.env.VIDEAS_LIVE && "set VIDEAS_LIVE=1" }, () =>
  assert.rejects(new Videas({ apiKey: "made-up" }).get("/v1/workspaces"), { status: 401, code: "unauthorized" }));
