# Videas for Node (unofficial sample)

A typed Node client for the [Videas](https://videas.com/en/developers/) API. One file, no dependencies, Node 18 or later. Every endpoint is typed from Videas's OpenAPI file. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with Videas.

```
npm install github:Vivek300705/videas-node
```

```js
import { Videas } from "videas-node";

const videas = new Videas({ apiKey: process.env.VIDEAS_API_KEY });

const assetId = await videas.addFile("lecture.mp4", { workspace_id: process.env.VIDEAS_WORKSPACE_ID, name: "Lecture 1" });

for await (const asset of videas.all("/v1/assets", { query: { type: ["video"], status: ["ready"] } })) {
  console.log(asset.name, asset.duration_ms);
}

const embed = await videas.post("/v1/assets/{asset_id}/embed", { params: { asset_id: assetId } });
```

Every other endpoint is `get`, `post`, `put`, `patch` or `delete` with the path from Videas's docs.

## Adding files

- `addFile(path or bytes, details)` sends the file and returns its asset id. Files over 32 MiB go in parts (tus). If the connection breaks, it asks Videas what arrived and goes on from there. At the end it compares the SHA-256 that Videas stored with the file it sent.
- `addFromLink({ workspace_id, source_url })` lets Videas download a file.
- `addHostedVideo({ workspace_id, third_party_url })` adds a video from YouTube, Vimeo or Dailymotion.

A new asset still has to be processed. Wait for the `asset.ready` webhook, or read `/v1/assets/{asset_id}`.

## Lost answers

- Sent twice, `addFromLink` and `addHostedVideo` would make two assets. After a lost answer they look the first one up by its `external_ref`, as Videas's docs advise, and send again only if there is none. This needs a key with `assets.library.read`. Without it you get the error, with `externalRef` and `unsure: true`.
- If the answer that opens an upload is lost, `addFile` opens a new one, because the token was in that answer. Videas then marks the first asset as `error` when its upload runs out.
- Reads, `PUT`, `PATCH`, `DELETE` and the calls the docs call safe are repeated. Other `POST` calls are sent once, except after a 429.

## Webhooks

```js
import { createServer } from "node:http";
import { verifyWebhook } from "videas-node";

createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  try {
    const event = verifyWebhook(Buffer.concat(parts), req.headers, process.env.VIDEAS_WEBHOOK_SECRET);
    if (event.type === "asset.ready") console.log(event.data.asset_id);
    res.writeHead(204).end();
  } catch {
    res.writeHead(400).end();
  }
}).listen(3000);
```

## What is tested

`npm test` runs against a local stand-in that breaks connections at different moments, and checks the example signature in Videas's docs. `VIDEAS_LIVE=1 npm test` also checks that the real API refuses a made-up key. It has not been run with a real key, so no file was sent to Videas.

MIT licence.
