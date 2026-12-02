import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { purgeObject } from "./index.js";

/**
 * `purgeObject` against stores that answer differently from S3. These are stand-ins that speak just enough of the
 * protocol; they say nothing about how any real service behaves.
 */
describe("purgeObject where a store answers differently from S3", () => {
  const requests: string[] = [];
  let store: { remove: number; list: "nothing" | "unsupported" | "stuck" | "denied" };
  let server: http.Server;
  const before = { ...process.env };

  const xml = (res: http.ServerResponse, status: number, body: string) => res.writeHead(status, { "content-type": "application/xml" }).end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
  const error = (res: http.ServerResponse, status: number, code: string) => xml(res, status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === "DELETE") return store.remove === 404 ? error(res, 404, "NoSuchKey") : void res.writeHead(204).end();
      if (store.list === "unsupported") return error(res, 501, "NotImplemented");
      if (store.list === "denied") return error(res, 403, "AccessDenied");
      // "stuck": a copy listed without a version id, which cannot be deleted by one.
      const entry = store.list === "stuck" ? "<Version><Key>f.csv</Key></Version>" : "";
      return xml(res, 200, `<ListVersionsResult><IsTruncated>false</IsTruncated>${entry}</ListVersionsResult>`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    Object.assign(process.env, { S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, S3_FORCE_PATH_STYLE: "true", AWS_ACCESS_KEY_ID: "x", AWS_SECRET_ACCESS_KEY: "y", AWS_REGION: "auto" });
  });
  afterAll(async () => {
    for (const name of ["S3_ENDPOINT", "S3_FORCE_PATH_STYLE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"]) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    await new Promise((done) => server.close(done));
  });
  beforeEach(() => void (requests.length = 0));

  it("is fine with a missing object being answered as not found", async () => {
    store = { remove: 404, list: "nothing" };
    await expect(purgeObject("b", "f.csv")).resolves.toBeUndefined();
  });

  it("deletes the object even where versions cannot be listed", async () => {
    store = { remove: 204, list: "unsupported" };
    await expect(purgeObject("b", "f.csv")).resolves.toBeUndefined();
    expect(requests.filter((r) => r.startsWith("DELETE /b/f.csv"))).toHaveLength(1);
  });

  it("fails, rather than claim success, while a copy is still listed or listing is refused", async () => {
    store = { remove: 204, list: "stuck" };
    await expect(purgeObject("b", "f.csv")).rejects.toThrow(/could not be deleted/);
    store = { remove: 204, list: "denied" };
    await expect(purgeObject("b", "f.csv")).rejects.toThrow();
  });
});
