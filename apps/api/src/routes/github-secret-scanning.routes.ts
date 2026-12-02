import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  checkGithubSignature,
  createGithubKeySource,
  type GithubKeySource,
} from "../lib/github-secret-scanning.js";
import { revokeLeakedKeys } from "../services/api-key-leak.service.js";
import { sendMail, type MailOptions } from "../services/mail.service.js";

export const GITHUB_SECRET_SCANNING_PATH =
  "/api/v1/integrations/github/secret-scanning";

/** GitHub may add fields, so unknown ones are ignored. */
const reportBody = z
  .array(
    z.object({
      token: z.string().min(1).max(500),
      url: z.string().max(2000).nullish(),
    }),
  )
  .min(1)
  .max(500);

const first = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v[0] : v;

/**
 * PAPI-110 (KEY-13): GitHub's secret scanning partner reports. No Skout login: GitHub's signature over
 * the raw body is the credential. The answer is the same whether or not a key was ours.
 */
export async function githubSecretScanningRoutes(
  app: FastifyInstance,
  opts: {
    keySource?: GithubKeySource;
    send?: (m: MailOptions) => Promise<unknown>;
  } = {},
) {
  const source = opts.keySource ?? createGithubKeySource();
  const send = opts.send ?? ((m: MailOptions) => sendMail(app.config, m));

  app.post(
    GITHUB_SECRET_SCANNING_PATH,
    {
      bodyLimit: 256 * 1024,
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const check = await checkGithubSignature(
        source,
        request.rawBody ?? "",
        first(request.headers["github-public-key-identifier"]),
        first(request.headers["github-public-key-signature"]),
      );
      if (check === "unavailable")
        return reply.code(503).send({ error: "signature_check_unavailable" });
      if (check === "invalid")
        return reply.code(401).send({ error: "invalid_signature" });
      const parsed = reportBody.safeParse(request.body);
      if (!parsed.success)
        return reply.code(400).send({ error: "invalid_report" });
      const pepper = app.config.API_KEY_PEPPER;
      // An error, not 200: a real leak must not be dropped quietly.
      if (!app.db || !pepper)
        return reply.code(503).send({ error: "not_configured" });
      await revokeLeakedKeys(
        app.db,
        {
          pepper,
          send,
          appUrl: app.config.INVITE_BASE_URL ?? app.config.FRONTEND_URL,
        },
        parsed.data.map((r) => ({ token: r.token, url: r.url ?? undefined })),
      );
      return reply.code(200).send({ received: true });
    },
  );
}
