/**
 * An OpenAI-compatible model server on localhost, registered in the test agent
 * directory's models.json. It lets a test drive the real RPC child end to end
 * without credentials. Import agent-dir.mts before this file.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_AGENT_DIR } from "./agent-dir.mts";

/** Serve every request as one answer, streamed chunk by chunk. */
export async function startFakeProvider(chunks: string[]) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (choice: object, extra: object = {}) =>
        res.write(`data: ${JSON.stringify({
          id: "fake", object: "chat.completion.chunk", model: "fake-model",
          choices: [{ index: 0, ...choice }], ...extra,
        })}\n\n`);
      for (const content of chunks) {
        send({ delta: { role: "assistant", content } });
        await new Promise((r) => setTimeout(r, 20));
      }
      send(
        { delta: {}, finish_reason: "stop" },
        { usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const modelsPath = join(TEST_AGENT_DIR, "models.json");
  writeFileSync(modelsPath, JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        api: "openai-completions",
        apiKey: "test-key",
        // Dollars per million tokens: one answer costs $0.001 in + $0.0002 out.
        models: [{ id: "fake-model", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));

  return {
    provider: "fake",
    modelId: "fake-model",
    async close() {
      rmSync(modelsPath, { force: true });
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
