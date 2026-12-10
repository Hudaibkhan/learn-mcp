// scripts/lib/embed-node.ts — the SAME two embedders, from Node.
//
// `npm run embed` and `npm run eval:retrieval` run on your computer, not
// in the Worker, so they cannot use the AI binding. The real model goes
// over Workers AI's REST API (book field guide F4) with a token from
// .env.embed — a git-ignored file Wrangler never reads, because Wrangler
// also picks up CLOUDFLARE_API_TOKEN for deploys and two token variables
// in one place is how a deploy token ends up calling a model (or the
// other way round). The test embedder is imported straight from
// src/embed.ts: identical numbers to the Worker's, by construction.

import { assertDimensions, testEmbed } from "../../src/embed.ts";

export type EmbedFn = (texts: string[]) => Promise<number[][]> | number[][];

const REST_BATCH = 32; // texts per API call; plenty for a policy set

function requireEnv(name: string, hint: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set — ${hint}`);
  return value;
}

// bge-m3 over the REST API. Chunks the batch, validates every vector, and
// fails with the API's own words when it fails — never a partial load.
async function embedViaWorkersAi(texts: string[]): Promise<number[][]> {
  const token = requireEnv(
    "WORKERS_AI_API_TOKEN",
    "copy .env.embed.example to .env.embed (git-ignored) and paste a Workers AI " +
      "Read+Edit token after it, plus your CLOUDFLARE_ACCOUNT_ID.",
  );
  const accountId = requireEnv(
    "CLOUDFLARE_ACCOUNT_ID",
    "add CLOUDFLARE_ACCOUNT_ID=... to .env.embed (Workers & Pages → Account Details).",
  );

  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += REST_BATCH) {
    const chunk = texts.slice(start, start + REST_BATCH);
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: chunk }),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Workers AI REST call failed: HTTP ${response.status} ${response.statusText}` +
          (body ? ` — ${body.slice(0, 300)}` : ""),
      );
    }
    const envelope = (await response.json()) as {
      success?: boolean;
      result?: { data?: unknown };
      errors?: Array<{ message?: string }>;
    };
    if (envelope.success === false) {
      const detail = envelope.errors?.map((error) => error.message).join("; ") ?? "no error detail";
      throw new Error(`Workers AI rejected the batch: ${detail}`);
    }
    const data = envelope.result?.data;
    if (!Array.isArray(data)) {
      throw new Error("Workers AI REST response has no result.data array — refusing to guess.");
    }
    const batch = data as number[][];
    assertDimensions(batch, "Workers AI REST (@cf/baai/bge-m3)");
    if (batch.length !== chunk.length) {
      throw new Error(
        `Workers AI returned ${batch.length} vector(s) for ${chunk.length} text(s) — refusing a partial batch.`,
      );
    }
    vectors.push(...batch);
  }
  return vectors;
}

// Pick the embedder from EMBEDDER (the same variable the Worker reads:
// .dev.vars loads it here). "test" — or any value at all on a forced
// test run — never touches the network or the token.
export function nodeEmbedder(forceTest = false): EmbedFn {
  const selected = forceTest ? "test" : (process.env.EMBEDDER ?? "workers-ai");
  if (selected === "test") return (texts) => testEmbed(texts);
  if (selected !== "workers-ai") {
    throw new Error(
      `EMBEDDER must be "workers-ai" or "test", got ${JSON.stringify(selected)} — ` +
        `refusing to guess which embedder produced the stored vectors.`,
    );
  }
  return embedViaWorkersAi;
}
