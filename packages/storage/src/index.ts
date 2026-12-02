import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  ListObjectVersionsCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";

export type ScrapeZone = "raw" | "clean" | "quarantine" | "manifests";

export interface StorageConfig {
  bucket: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}

export interface ScrapeStorageLike {
  putJson(key: string, data: unknown): Promise<string>;
  putJsonl(key: string, lines: unknown[]): Promise<string>;
  getText(key: string): Promise<string>;
  getJsonl<T = unknown>(key: string): Promise<T[]>;
}

/** S3 layout per scraping-platform-architecture.md */
export function scrapeKey(
  zone: ScrapeZone,
  source: string,
  jobId: string,
  filename = "records.jsonl"
): string {
  const date = new Date().toISOString().slice(0, 10);
  if (zone === "manifests") return `${zone}/${source}/${date}/${jobId}.json`;
  return `${zone}/${source}/${date}/${jobId}/${filename}`;
}

function createS3Client(): S3Client {
  const opts: S3ClientConfig = {
    region: process.env.AWS_REGION ?? "us-east-1",
  };
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (accessKeyId && secretAccessKey) {
    opts.credentials = { accessKeyId, secretAccessKey };
  }
  if (process.env.S3_ENDPOINT) {
    opts.endpoint = process.env.S3_ENDPOINT;
    opts.forcePathStyle = process.env.S3_FORCE_PATH_STYLE === "true";
  }
  return new S3Client(opts);
}

export class ScrapeStorage implements ScrapeStorageLike {
  private readonly client: S3Client;

  constructor(private readonly config: StorageConfig) {
    const opts: S3ClientConfig = {
      region: config.region ?? process.env.AWS_REGION ?? "us-east-1",
    };
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    if (accessKeyId && secretAccessKey) {
      opts.credentials = { accessKeyId, secretAccessKey };
    }
    if (config.endpoint) {
      opts.endpoint = config.endpoint;
      opts.forcePathStyle = config.forcePathStyle ?? true;
    }
    this.client = new S3Client(opts);
  }

  async putJson(key: string, data: unknown): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: JSON.stringify(data),
        ContentType: "application/json",
      })
    );
    return key;
  }

  async putJsonl(key: string, lines: unknown[]): Promise<string> {
    const body = lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : "");
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: "application/x-ndjson",
      })
    );
    return key;
  }

  async getText(key: string): Promise<string> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key })
    );
    return (await res.Body?.transformToString()) ?? "";
  }

  async getJsonl<T = unknown>(key: string): Promise<T[]> {
    const text = await this.getText(key);
    if (!text.trim()) return [];
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  }
}

/** Local filesystem fallback for dev when SCRAPE_BUCKET is unset. */
export class LocalScrapeStorage implements ScrapeStorageLike {
  constructor(private readonly rootDir: string) {}

  private resolve(key: string) {
    return path.join(this.rootDir, key);
  }

  async putJson(key: string, data: unknown): Promise<string> {
    const file = this.resolve(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data), "utf8");
    return key;
  }

  async putJsonl(key: string, lines: unknown[]): Promise<string> {
    const body = lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : "");
    const file = this.resolve(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body, "utf8");
    return key;
  }

  async getText(key: string): Promise<string> {
    return readFile(this.resolve(key), "utf8");
  }

  async getJsonl<T = unknown>(key: string): Promise<T[]> {
    const text = await this.getText(key);
    if (!text.trim()) return [];
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  }
}

export function createScrapeStorage(bucket: string): ScrapeStorage {
  return new ScrapeStorage({
    bucket,
    region: process.env.AWS_REGION,
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  });
}

/** Monorepo root `.scrape-data` — shared by all scraper workers in local dev. */
export function defaultLocalScrapeDir(): string {
  if (process.env.SCRAPE_LOCAL_DIR) return process.env.SCRAPE_LOCAL_DIR;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  return path.join(repoRoot, ".scrape-data");
}

/** S3 when SCRAPE_BUCKET is set; otherwise repo-root `.scrape-data` (dev). */
export function resolveScrapeStorage(): ScrapeStorageLike {
  const bucket = process.env.SCRAPE_BUCKET;
  if (bucket) return createScrapeStorage(bucket);
  return new LocalScrapeStorage(defaultLocalScrapeDir());
}

export const CSV_EXPORT_PRESIGN_SECONDS = 900;

export interface StoredExport {
  key: string;
  filename: string;
  inline: boolean;
  content?: string;
}

function exportKey(workspaceId: string, listId: string, filename: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return `exports/${workspaceId}/${listId}/${ts}-${filename}`;
}

/** Upload list CSV to S3 or keep inline for local dev. */
export async function storeCsvExport(
  bucket: string | undefined,
  workspaceId: string,
  listId: string,
  filename: string,
  content: string
): Promise<StoredExport> {
  const key = exportKey(workspaceId, listId, filename);

  if (!bucket) {
    return { key, filename, inline: true, content };
  }

  const client = createS3Client();

  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: content,
      ContentType: "text/csv; charset=utf-8",
    })
  );

  return { key, filename, inline: false };
}

/** Repo-root `.cops-documents` — contract files in local dev when no bucket is configured. */
export function defaultLocalDocumentDir(): string {
  if (process.env.COPS_DOCUMENTS_LOCAL_DIR) return process.env.COPS_DOCUMENTS_LOCAL_DIR;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(path.resolve(here, "../../.."), ".cops-documents");
}

export async function writeLocalDocument(key: string, body: Uint8Array): Promise<void> {
  const file = path.join(defaultLocalDocumentDir(), key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body);
}

export async function readLocalDocument(key: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(path.join(defaultLocalDocumentDir(), key)));
  } catch {
    return null;
  }
}

// The presigner and the S3 client resolve different @smithy/types copies in this monorepo; the
// runtime objects are the same, only the declared middleware types differ.
type Signable = Parameters<typeof getSignedUrl>[0];
const signer = () => createS3Client() as unknown as Signable;

/**
 * A URL the browser PUTs the file to directly, so the bytes never pass through the API. The
 * SHA-256 is part of the signature: the store refuses a body whose hash differs.
 */
export async function presignDocumentPut(bucket: string, key: string, opts: { sha256Hex: string; bytes: number; contentType: string; expiresIn: number }) {
  const checksum = Buffer.from(opts.sha256Hex, "hex").toString("base64");
  const url = await getSignedUrl(
    signer(),
    new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: opts.contentType, ContentLength: opts.bytes, ChecksumSHA256: checksum }) as unknown as Parameters<typeof getSignedUrl>[1],
    // Keep the checksum as a signed header: by default the presigner moves x-amz-* values into the
    // query string, and storage then refuses the browser's x-amz-checksum-sha256 header as unsigned.
    {
      expiresIn: opts.expiresIn,
      signableHeaders: new Set(["content-type", "x-amz-checksum-sha256"]),
      unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
    }
  );
  return { url, headers: { "Content-Type": opts.contentType, "x-amz-checksum-sha256": checksum } };
}

/** A short-lived URL to read the file directly from the store (opening it, or the e-sign provider). */
export async function presignDocumentGet(bucket: string, key: string, opts: { expiresIn: number; fileName?: string }) {
  return getSignedUrl(
    signer(),
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(opts.fileName ? { ResponseContentDisposition: `inline; filename="${opts.fileName.replace(/[^\w. -]/g, "_")}"` } : {}),
    }) as unknown as Parameters<typeof getSignedUrl>[1],
    { expiresIn: opts.expiresIn }
  );
}

/** Size and first bytes of a stored file, or null when it is not there. Reads 8 bytes, not the file. */
export async function inspectDocument(bucket: string, key: string): Promise<{ bytes: number; head: Uint8Array } | null> {
  const client = createS3Client();
  try {
    const meta = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    const part = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: "bytes=0-7" }));
    return { bytes: Number(meta.ContentLength ?? 0), head: (await part.Body?.transformToByteArray()) ?? new Uint8Array() };
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404 || status === 403) return null;
    throw error;
  }
}

/** Removes a stored document. Deleting a key that is not there is not an error. */
export async function deleteDocument(bucket: string, key: string): Promise<void> {
  await createS3Client().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export async function deleteLocalDocument(key: string): Promise<void> {
  await rm(path.join(defaultLocalDocumentDir(), key), { force: true });
}

/** An answer that means there is nothing there to delete. S3 deletes a missing object quietly; others may not. */
const isMissing = (error: unknown) => {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === "NoSuchKey" || e.name === "NoSuchVersion" || e.$metadata?.httpStatusCode === 404;
};
const unsupported = (error: unknown) => {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === "NotImplemented" || e.$metadata?.httpStatusCode === 501;
};

/**
 * Removes every stored copy of one object: in a versioned bucket a plain delete only hides it, so each version and
 * delete marker is then deleted by its id. A store that cannot list versions keeps none, and the plain delete is all
 * there is. Needs permission to list and delete versions. Removing an object that is not there is not an error; a copy
 * still listed afterwards is one.
 */
export async function purgeObject(bucket: string, key: string): Promise<void> {
  const client = createS3Client();
  const remove = async (VersionId?: string) => {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, ...(VersionId ? { VersionId } : {}) }));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  /** The ids of what is still listed under exactly this key. */
  const listed = async () => {
    const found: Array<string | undefined> = [];
    let from: { KeyMarker?: string; VersionIdMarker?: string } = {};
    for (;;) {
      const page = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key, ...from }));
      // The prefix also matches longer keys; only this one counts.
      for (const entry of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) if (entry.Key === key) found.push(entry.VersionId);
      if (!page.IsTruncated) return found;
      from = { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker };
    }
  };
  await remove();
  try {
    for (const id of await listed()) if (id) await remove(id);
    const left = await listed();
    if (left.length) throw new Error(`${left.length} stored copies of an object could not be deleted`);
  } catch (error) {
    if (!unsupported(error)) throw error;
  }
}

export async function readCsvExport(bucket: string, key: string): Promise<string> {
  const client = createS3Client();
  const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return (await res.Body?.transformToString()) ?? "";
}

/** Uploads a file from disk without reading it into memory. */
export async function putObjectFromFile(bucket: string, key: string, filePath: string, contentType: string): Promise<void> {
  const { size } = await stat(filePath);
  const body = createReadStream(filePath);
  try {
    await createS3Client().send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType }));
  } finally {
    body.destroy();
  }
}

/** The stored object as a stream, or null when it is not there. */
export async function getObjectStream(bucket: string, key: string): Promise<Readable | null> {
  try {
    const res = await createS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return (res.Body as Readable | undefined) ?? null;
  } catch (error) {
    const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}
