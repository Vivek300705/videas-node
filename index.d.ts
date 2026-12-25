import type { components, paths, webhooks } from "./api.js";

type Method = "get" | "post" | "put" | "patch" | "delete";
export type Schemas = components["schemas"];

/** The paths that have this method. */
type Path<M extends Method> = { [P in keyof paths]: paths[P][M] extends { responses: unknown } ? P : never }[keyof paths];

type Good<R> = { [S in keyof R & (200 | 201 | 202 | 204)]: R[S] extends { content: { "application/json": infer T } } ? T : undefined }[keyof R & (200 | 201 | 202 | 204)];
type Answer<O> = O extends { responses: infer R } ? Good<R> : never;

type Params<O> = O extends { parameters: { path: infer T } } ? { params: T } : {};
type Query<O> = O extends { parameters: { query?: infer T } } ? { query?: T } : {};
type Body<O> = O extends { requestBody: { content: infer C } }
  ? C extends { "application/json": infer B }
    ? { body: B }
    : { body: Uint8Array; contentType: keyof C }
  : O extends { requestBody?: { content: { "application/json": infer B } } }
    ? { body?: B }
    : {};
type Options<O> = Params<O> & Query<O> & Body<O>;
type Args<T> = {} extends T ? [options?: T] : [options: T];
type Call<P extends Path<M>, M extends Method> = Args<Options<paths[P][M]>>;

type Item<P extends Path<"get">> = Answer<paths[P]["get"]> extends { data: (infer T)[]; next?: string | null } ? T : never;
type ListPath = { [P in Path<"get">]: [Item<P>] extends [never] ? never : P }[Path<"get">];

export class VideasError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** Videas's own code, or one of: no_answer, unreadable, no_progress, file_changed, wrong_offset, checksum, invalid_signature, too_old. */
  code?: string;
  reason?: string;
  /** Quote it when you ask Videas about an error. */
  requestId?: string;
  /** Look the asset up with it before you add the file again. */
  externalRef?: string;
  /** The asset of an upload that stopped halfway. */
  assetId?: string;
  /** True when the call may have worked anyway. */
  unsure?: boolean;
  body?: any;
  /** Seconds. */
  retryAfter?: number;
}

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Milliseconds for one try. */
  timeout?: number;
  /** Milliseconds for one part of a file, at most 32 MiB. */
  uploadTimeout?: number;
  maxRetries?: number;
  /** Milliseconds before the first repeat. It doubles each time. */
  retryDelay?: number;
}

type FileDetails = Omit<Schemas["CreateUploadRequest"], "size_bytes" | "source_url" | "filename">;

export class Videas {
  constructor(options: ClientOptions);
  /** Adds a file from this computer and returns its asset_id. It is not processed yet. */
  addFile(path: string, details: FileDetails & { filename?: string }): Promise<string>;
  addFile(bytes: Uint8Array, details: FileDetails & { filename: string }): Promise<string>;
  /** Lets Videas download a file from a link and returns its asset_id. */
  addFromLink(details: Omit<Schemas["CreateUploadRequest"], "size_bytes" | "source_url"> & { source_url: string }): Promise<string>;
  /** Adds a video hosted on YouTube, Vimeo or Dailymotion and returns its asset_id. */
  addHostedVideo(details: Schemas["CreateAssetRequest"]): Promise<string>;
  /** Every item of a list, page after page. */
  all<P extends ListPath>(path: P, ...options: Call<P, "get">): AsyncGenerator<Item<P>, void, void>;
  get<P extends Path<"get">>(path: P, ...options: Call<P, "get">): Promise<Answer<paths[P]["get"]>>;
  post<P extends Path<"post">>(path: P, ...options: Call<P, "post">): Promise<Answer<paths[P]["post"]>>;
  put<P extends Path<"put">>(path: P, ...options: Call<P, "put">): Promise<Answer<paths[P]["put"]>>;
  patch<P extends Path<"patch">>(path: P, ...options: Call<P, "patch">): Promise<Answer<paths[P]["patch"]>>;
  delete<P extends Path<"delete">>(path: P, ...options: Call<P, "delete">): Promise<Answer<paths[P]["delete"]>>;
}

export type WebhookEvent = {
  [K in keyof webhooks]: webhooks[K] extends { post: { requestBody?: { content: { "application/json": infer T } } } } ? T : never;
}[keyof webhooks];

/** Checks a webhook and returns its event. Throws a VideasError with code "invalid_signature" or "too_old". */
export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | string[] | undefined>,
  secret: string,
  options?: { /** For tests. */ now?: number },
): WebhookEvent;
