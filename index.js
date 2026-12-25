import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 60_000;
const CHUNK = 32 * 1024 * 1024; // held in memory while it is sent
// The POST calls Videas's docs call safe to send again. Every GET, PUT, PATCH and DELETE is.
const REPEATABLE = /^POST (.*\/embed|.*\/recoveries)$/;

export class VideasError extends Error {
  constructor(message, { status, code, reason, requestId, externalRef, assetId, unsure, body, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "VideasError";
    this.status = status; // undefined when there was no answer
    this.code = code;
    this.reason = reason;
    this.requestId = requestId; // quote it when you ask Videas about an error
    this.externalRef = externalRef; // look the asset up with it before you add the file again
    this.assetId = assetId; // the asset of an upload that stopped halfway
    this.unsure = unsure; // true when the call may have worked anyway
    this.body = body;
    this.retryAfter = retryAfter; // seconds
  }
}

const segment = (name, value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError(`"${name}" is missing or not usable in a path`);
  return encodeURIComponent(text);
};
const isLost = (error) => error.status >= 500 || error.code === "no_answer" || error.code === "unreadable";

export class Videas {
  #key;
  #options;

  constructor({ apiKey, ...options } = {}) {
    if (!apiKey) throw new TypeError("Videas needs an apiKey");
    // fetch would print a key it cannot send, so it is refused here without showing it.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new TypeError("The Videas key has a space, line break or other character that cannot be sent");
    this.#key = apiKey;
    this.#options = { baseUrl: "https://api.videas.com", timeout: 60_000, uploadTimeout: 600_000, maxRetries: 3, retryDelay: 1000, ...options };
  }

  get(path, options) {
    return this.#request("GET", path, options);
  }
  post(path, options) {
    return this.#request("POST", path, options);
  }
  put(path, options) {
    return this.#request("PUT", path, options);
  }
  patch(path, options) {
    return this.#request("PATCH", path, options);
  }
  delete(path, options) {
    return this.#request("DELETE", path, options);
  }

  /** Every item of a list, page after page. */
  async *all(path, { query, ...options } = {}) {
    for (let after = query?.after; ; ) {
      const { data, next } = await this.#request("GET", path, { ...options, query: { ...query, after } });
      yield* data; // a page may be empty while there is a next one
      if (!next) return;
      if (next === after) throw new VideasError("Videas gave the same page again", { code: "no_progress" });
      after = next;
    }
  }

  /** Adds a file from this computer (a path or its bytes) and returns its asset_id. It is not processed yet. */
  async addFile(file, body) {
    const handle = typeof file === "string" ? await open(file) : undefined;
    try {
      const size = handle ? (await handle.stat()).size : file.byteLength;
      if (!size) throw new TypeError("The file is empty");
      const { upload_url, upload_token, max_put_bytes, asset_id } = await this.#openUpload({
        filename: handle && basename(file), external_ref: randomUUID(), ...body, size_bytes: size,
      });
      const read = async (start, length) => {
        if (!handle) return file.subarray(start, start + length);
        const buffer = Buffer.alloc(length);
        for (let have = 0; have < length; ) {
          const { bytesRead } = await handle.read(buffer, have, length - have, start + have);
          if (!bytesRead) throw new VideasError("The file became shorter while it was being sent", { code: "file_changed" });
          have += bytesRead;
        }
        return buffer;
      };
      try {
        await this.#send({ url: upload_url, token: upload_token, size, chunk: Math.min(max_put_bytes ?? CHUNK, CHUNK), read });
      } catch (error) {
        error.assetId = asset_id;
        throw error;
      }
      return asset_id;
    } finally {
      await handle?.close();
    }
  }

  /** Lets Videas download a file from a link and returns its asset_id. */
  addFromLink(body) {
    return this.#createAsset("/v1/uploads", "asset_id", body);
  }

  /** Adds a video hosted on YouTube, Vimeo or Dailymotion and returns its asset_id. */
  addHostedVideo(body) {
    return this.#createAsset("/v1/assets", "id", body);
  }

  /** Repeating these makes a second asset, so after a lost answer the first one is looked for by its external_ref. */
  async #createAsset(path, idField, body) {
    body = { ...body, external_ref: body.external_ref ?? randomUUID() };
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.#request("POST", path, { body }))[idField];
      } catch (error) {
        error.externalRef = body.external_ref;
        if (!isLost(error)) throw error;
        let found;
        try {
          found = await this.#findAsset(body.external_ref, started);
        } catch {
          throw error; // the key may not read the library, so nobody knows: do not repeat
        }
        if (found) return found;
        if (attempt >= this.#options.maxRetries) throw error;
      }
    }
  }

  async #findAsset(external_ref, started) {
    for (let look = 0; look < 3; look++) {
      await sleep(this.#options.retryDelay * 2 ** look); // the first try may still be running
      for await (const { id, created_at } of this.all("/v1/assets", { query: { external_ref } })) {
        // external_ref need not be unique, so an older asset is not this one. Five minutes allow for a wrong clock.
        if (Date.parse(created_at) > started - 300_000) return id;
      }
    }
  }

  /** The token to send a file with is only in the first answer, so after a lost one a new upload is opened, as the docs say. */
  async #openUpload(body) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#request("POST", "/v1/uploads", { body });
      } catch (error) {
        error.externalRef = body.external_ref;
        if (!isLost(error) || attempt >= this.#options.maxRetries) throw error;
        await sleep(this.#options.retryDelay * 2 ** attempt);
      }
    }
  }

  /** One PUT for a small file, tus 1.0 in chunks for a larger one. */
  async #send({ url, token, size, chunk, read }) {
    const whole = size <= chunk;
    const hash = createHash("sha256");
    const headers = { "x-upload-token": token };
    const tus = { "tus-resumable": "1.0.0" };
    const call = (method, extra, body) => this.#once(url, { method, headers: { ...headers, ...extra }, body }, this.#options.uploadTimeout);
    const offsetOf = (response) => {
      const offset = response.headers.get("upload-offset");
      if (!/^\d+$/.test(offset ?? "")) throw new VideasError("Videas did not say how much of the file it has", { code: "unreadable" });
      return Number(offset);
    };
    for (let start = 0; start < size; start += chunk) {
      const bytes = await read(start, Math.min(chunk, size - start));
      hash.update(bytes);
      let at = start;
      let failures = 0;
      while (at < start + bytes.length) {
        try {
          let response;
          if (failures) at = offsetOf(await this.#retry(() => call("HEAD", tus))); // ask what arrived
          if (at < start || at > start + bytes.length) throw new VideasError("Videas has a different part of the file", { code: "wrong_offset" });
          if (at === start + bytes.length) break;
          if (whole) {
            response = await call("PUT", { "content-type": "application/octet-stream" }, bytes); // a broken one stores nothing
            at = size;
          } else {
            response = await call("PATCH", { ...tus, "content-type": "application/offset+octet-stream", "upload-offset": String(at) }, bytes.subarray(at - start));
            const now = offsetOf(response);
            if (now <= at) throw new VideasError("Videas did not take the next part of the file", { code: "wrong_offset" });
            at = now;
          }
          const stored = at === size && response.headers.get("x-checksum-sha256");
          if (stored && stored.toLowerCase() !== hash.copy().digest("hex")) throw new VideasError("Videas stored something else than this file", { code: "checksum" });
        } catch (error) {
          // 409: the offset is not what Videas has, so the next round asks for it.
          const wait = this.#wait(failures, error);
          if (!(isLost(error) || error.status === 429 || (error.status === 409 && !whole)) || failures >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
          failures++;
          await sleep(wait);
        }
      }
    }
  }

  #wait(attempt, error) {
    return Math.max(this.#options.retryDelay * 2 ** attempt * (0.5 + Math.random() / 2), (error.retryAfter ?? 0) * 1000);
  }

  async #retry(run, repeatable = true) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const wait = this.#wait(attempt, error);
        if (!(error.status === 429 || (repeatable && isLost(error))) || attempt >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #request(method, path, { params, query = {}, body, contentType = "application/json" } = {}) {
    const url = new URL(this.#options.baseUrl + path.replace(/\{(\w+)\}/g, (_, name) => segment(name, params?.[name])));
    for (const [name, value] of Object.entries(query)) {
      if (value == null) continue;
      // Videas takes several values with commas, but "tag" once for each word.
      if (name === "tag") for (const word of [value].flat()) url.searchParams.append(name, word);
      else url.searchParams.set(name, value);
    }
    const headers = { authorization: `Bearer ${this.#key}` };
    if (body !== undefined) {
      headers["content-type"] = contentType;
      if (contentType === "application/json") body = JSON.stringify(body);
    }
    const answer = await this.#retry(async () => {
      try {
        return await this.#once(url, { method, headers, body }, this.#options.timeout);
      } catch (error) {
        error.unsure = method !== "GET" && isLost(error);
        throw error;
      }
    }, method !== "POST" || REPEATABLE.test(`${method} ${path}`));
    return answer.body;
  }

  async #once(url, init, timeout) {
    let response, text;
    try {
      // Videas never redirects a call, and following one could hand the key or token to somebody else.
      response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeout) });
      text = await response.text(); // read here, so an answer that breaks off counts as lost
    } catch (cause) {
      throw new VideasError(`No answer from Videas: ${cause.message}`, { code: "no_answer", cause });
    }
    const { ok, status, headers } = response;
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch (cause) {
      if (ok) throw new VideasError("Videas answered with something that is not JSON", { status, code: "unreadable", body: text, cause });
    }
    if (ok) return { body, headers };
    throw new VideasError(body?.message ?? `Videas answered ${status}`, {
      status, code: body?.code, reason: body?.reason, requestId: body?.request_id, body: body ?? text, retryAfter: Number(headers.get("retry-after")) || undefined,
    });
  }
}

/** Checks a webhook and returns its event. Give it the raw body, not the parsed one. */
export function verifyWebhook(rawBody, headers, secret, { now = Date.now() } = {}) {
  if (!secret) throw new TypeError("verifyWebhook needs the endpoint's secret");
  const header = (name) => String(headers.get?.(name) ?? headers[name] ?? "");
  const id = header("webhook-id");
  const time = header("webhook-timestamp");
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = Buffer.from(`v1,${createHmac("sha256", key).update(`${id}.${time}.`).update(rawBody).digest("base64")}`);
  // There are two signatures for a day after a new secret is made.
  const valid = header("webhook-signature").split(" ").some((one) => {
    const given = Buffer.from(one);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!id || !valid) throw new VideasError("Not a valid Videas webhook", { code: "invalid_signature" });
  if (!(Math.abs(now / 1000 - Number(time)) <= 300)) throw new VideasError("This Videas webhook is too old", { code: "too_old" });
  return JSON.parse(Buffer.from(rawBody).toString());
}
