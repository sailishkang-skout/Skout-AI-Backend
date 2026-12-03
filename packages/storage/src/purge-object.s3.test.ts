import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import { CreateBucketCommand, DeleteBucketCommand, ListObjectVersionsCommand, PutBucketVersioningCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { deleteDocument, getObjectStream, purgeObject } from "./index.js";

/**
 * `purgeObject` against a real S3-compatible server with versioning on. Runs only when pointed at a disposable one:
 *   S3_PURGE_TEST_ENDPOINT=http://127.0.0.1:59000 AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... npx vitest run
 * It makes its own bucket and removes it.
 */
const endpoint = process.env.S3_PURGE_TEST_ENDPOINT;

describe.skipIf(!endpoint)("purgeObject on a versioned bucket", () => {
  const bucket = `purge-test-${Date.now()}`;
  let client: S3Client;
  const before = { endpoint: process.env.S3_ENDPOINT, style: process.env.S3_FORCE_PATH_STYLE };

  beforeAll(async () => {
    process.env.S3_ENDPOINT = endpoint;
    process.env.S3_FORCE_PATH_STYLE = "true";
    client = new S3Client({ endpoint, forcePathStyle: true, region: process.env.AWS_REGION ?? "us-east-1" });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    await client.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
  });
  afterAll(async () => {
    for (const key of ["a.csv", "a.csv.bak", "many.csv"]) await purgeObject(bucket, key).catch(() => {});
    await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {});
    process.env.S3_ENDPOINT = before.endpoint ?? "";
    process.env.S3_FORCE_PATH_STYLE = before.style ?? "";
  });

  const put = (key: string, body: string) => client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
  const copies = async (key: string) => {
    const page = await client.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: key }));
    return [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter((v) => v.Key === key).length;
  };

  it("removes every version and delete marker of that key alone", async () => {
    await put("a.csv", "first");
    await put("a.csv", "second");
    await put("a.csv.bak", "neighbour");
    // A plain delete only hides the file: its versions are still there.
    await deleteDocument(bucket, "a.csv");
    expect(await getObjectStream(bucket, "a.csv")).toBeNull();
    expect(await copies("a.csv")).toBe(3);
    await purgeObject(bucket, "a.csv");
    expect(await copies("a.csv")).toBe(0);
    expect(await copies("a.csv.bak")).toBe(1);
    expect(await getObjectStream(bucket, "a.csv.bak")).toBeInstanceOf(Readable);
  });

  it("goes through more versions than one page lists, and is fine with nothing there", async () => {
    for (let i = 0; i < 1_005; i += 1) await put("many.csv", String(i));
    await purgeObject(bucket, "many.csv");
    expect(await copies("many.csv")).toBe(0);
    await purgeObject(bucket, "many.csv");
  }, 120_000);
});
