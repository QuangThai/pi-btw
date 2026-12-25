import "./support/agent-dir.mts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { startFakeProvider } from "./support/fake-provider.mts";
import { BtwChild, buildPiRpcInvocation, PartialMessage, summarizeProviderError } from "../src/btw-child.ts";

test("PartialMessage assembles the deltas Pi 0.84+ sends", () => {
  const partial = new PartialMessage();
  assert.equal(partial.apply(undefined), undefined);
  assert.equal(partial.apply({ type: "text_start", contentIndex: 1 }), undefined);
  assert.equal(partial.apply({ type: "thinking_delta", contentIndex: 0, delta: "hmm" }), "hmm");
  assert.equal(partial.apply({ type: "text_delta", contentIndex: 1, delta: "Hel" }), "hmm\n\nHel");
  assert.equal(partial.apply({ type: "text_delta", contentIndex: 1, delta: "lo" }), "hmm\n\nHello");
  assert.equal(partial.apply({ type: "toolcall_delta", contentIndex: 2, delta: '{"path"' }), undefined);
  // The end event is authoritative.
  assert.equal(partial.apply({ type: "text_end", contentIndex: 1, content: "Hello!" }), "hmm\n\nHello!");

  partial.reset();
  assert.equal(partial.apply({ type: "text_delta", contentIndex: 0, delta: "next" }), "next");
});

test("PartialMessage reads the cumulative snapshot older Pi sends", () => {
  const partial = new PartialMessage();
  const snapshot = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
  assert.equal(partial.apply({ type: "text_delta", contentIndex: 0, delta: "a", partial: snapshot("a") }), "a");
  assert.equal(partial.apply({ type: "text_delta", contentIndex: 0, delta: "b", partial: snapshot("ab") }), "ab");
});

test("summarizeProviderError strips HTML error pages down to readable text", () => {
  const htmlError =
    '404 <!DOCTYPE html><html><head><style>a{color:red}</style>' +
    "<script>var x=1;</script></head><body><h1>404 - Page Not Found</h1></body></html>";
  const summary = summarizeProviderError(htmlError);

  assert.ok(summary.startsWith("404"), summary);
  assert.doesNotMatch(summary, /</, "markup must be gone");
  assert.doesNotMatch(summary, /var x=1/, "scripts must be gone");
  assert.doesNotMatch(summary, /color:red/, "styles must be gone");
  assert.ok(summary.includes("Page Not Found"), summary);
});

test("summarizeProviderError caps length and leaves plain messages intact", () => {
  const plain = "Codex error: model not supported for this account.";
  assert.equal(summarizeProviderError(plain), plain);
  assert.equal(summarizeProviderError("x".repeat(500)).length, 300);
});

test("builds a runtime-safe Pi RPC invocation", () => {
  const invocation = buildPiRpcInvocation("openai-codex", "gpt-5.6-luna");
  const modeIndex = invocation.args.indexOf("--mode");
  const toolsIndex = invocation.args.indexOf("--tools");

  assert.equal(invocation.command, process.execPath);
  assert.equal(invocation.args[modeIndex + 1], "rpc");
  assert.equal(invocation.args[toolsIndex + 1], "read,grep,find,ls");
  assert.ok(invocation.args.includes("--no-extensions"));
  assert.ok(invocation.args.includes("--no-session"));
  // A child lives for seconds; startup network calls are pure latency.
  assert.ok(invocation.args.includes("--offline"));

  if (!process.versions.bun) {
    // The file the `pi` command runs: dist/bundle/cli.js on Pi 1.x, dist/cli.js before.
    const manifest = JSON.parse(readFileSync(join(getPackageDir(), "package.json"), "utf8"));
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin.pi;
    assert.equal(invocation.args[0], join(getPackageDir(), bin));
    assert.match(invocation.args[0] ?? "", /[\\/]dist[\\/](bundle[\\/])?cli\.js$/);
  }
});

test("starts the RPC child, completes the handshake, and shuts down", async () => {
  const child = new BtwChild(process.cwd(), "openai-codex", "gpt-5.6-luna");
  try {
    await child.ready();
    assert.equal(child.details.errorMessage, undefined);
  } finally {
    await child.stop();
  }
});

test("streams each answer from the real RPC child and prices it separately", async () => {
  const fake = await startFakeProvider(["one ", "two ", "three"]);
  const child = new BtwChild(process.cwd(), fake.provider, fake.modelId);
  try {
    await child.ready();
    // The second question must not start from the first one's text or cost.
    for (let i = 0; i < 2; i++) {
      const partials: string[] = [];
      const answer = await child.ask("count", (text) => partials.push(text));
      assert.equal(answer, "one two three");
      assert.ok(partials.length > 1, `expected live updates, got ${JSON.stringify(partials)}`);
      assert.ok("one two three".startsWith(partials[0]!.trim()) && partials[0] !== answer, partials[0]);
      assert.equal(partials.at(-1), "one two three");

      const usage = child.details.lastAskUsage!;
      assert.equal(usage.output, 100);
      assert.ok(Math.abs(usage.cost - 0.0012) < 1e-9, String(usage.cost));
      assert.ok(Math.abs(usage.costParts!.input - 0.001) < 1e-9, JSON.stringify(usage.costParts));
      assert.ok(Math.abs(usage.costParts!.output - 0.0002) < 1e-9, JSON.stringify(usage.costParts));
    }
  } finally {
    await child.stop();
    await fake.close();
  }
});

test("surfaces startup errors and still cleans up", async () => {
  const missingCwd = join(tmpdir(), `pi-btw-missing-${process.pid}-${Date.now()}`);
  const child = new BtwChild(missingCwd, "openai-codex", "gpt-5.6-luna");

  await assert.rejects(child.ready(), /btw child process error/);
  assert.match(child.details.errorMessage ?? "", /ENOENT/);
  await child.stop();
});
