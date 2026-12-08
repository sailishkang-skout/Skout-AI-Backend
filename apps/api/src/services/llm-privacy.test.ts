import { describe, expect, it, vi } from "vitest";
import { llmChat, LLM_PURPOSES, redactPii, REDACTED_PURPOSES } from "./llm-gateway.js";
import { getAiDataProcessingDisclosure } from "./ai-data-processing.js";

describe("redactPii (review §10.3)", () => {
  it("replaces email addresses and phone numbers", () => {
    expect(redactPii("Reach me at ada.lovelace+work@acme.co.uk please")).toBe("Reach me at [email] please");
    expect(redactPii("Call +44 20 7946 0958 or (415) 555-0132")).toBe("Call [phone] or [phone]");
    expect(redactPii("my cell: 9876543210")).toBe("my cell: [phone]");
  });

  it("leaves dates, money, short numbers and ids alone", () => {
    const text = "Meet on 2026-12-03 at 10:30, budget $50,000, order 12345, id 7f3e9c2a-1b4d-4e8f-9a6b-2c5d8e1f0a3b";
    expect(redactPii(text)).toBe(text);
  });
});

describe("gateway redaction by purpose", () => {
  const capture = () => {
    const create = vi.fn().mockResolvedValue({ choices: [{ message: { content: "{}" } }] });
    return { client: { chat: { completions: { create } } } as never, create };
  };
  const messages = [{ role: "user" as const, content: "Reply from ada@acme.com, phone +1 415 555 0132" }];

  it("redacts for a purpose that does not need contact details", async () => {
    const { client, create } = capture();
    await llmChat({ purpose: "reply_tag", apiKey: "k", client }, { messages });
    expect(create.mock.calls[0]![0].messages[0].content).toBe("Reply from [email], phone [phone]");
  });

  it("does not redact where the details are the point (extracting contacts from a file)", async () => {
    const { client, create } = capture();
    await llmChat({ purpose: "import_extract", apiKey: "k", client }, { messages });
    expect(create.mock.calls[0]![0].messages[0].content).toContain("ada@acme.com");
  });
});

describe("AI data-processing disclosure", () => {
  it("covers every AI feature and states redaction from the same set the gateway uses", () => {
    const d = getAiDataProcessingDisclosure();
    expect(d.features.length).toBeGreaterThanOrEqual(20);
    for (const f of d.features) {
      expect(f.dataSent.length, f.purpose).toBeGreaterThan(0);
      expect(f.emailsAndPhonesRedacted).toBe(REDACTED_PURPOSES.has(f.purpose));
    }
    expect(d.retentionDays.llmCalls).toBe(400);
  });

  it("names no provider, model or vendor, and lists the revenue features computed inside Skout", () => {
    const d = getAiDataProcessingDisclosure();
    const text = JSON.stringify(d).toLowerCase();
    for (const term of ["openrouter", "openai", "anthropic", "gpt", "claude", "model configured", "fenced"]) {
      expect(text, term).not.toContain(term);
    }
    expect(d.features.map((f) => f.purpose).sort()).toEqual([...LLM_PURPOSES].sort());
    expect(d.features.find((f) => f.purpose === "cro_copilot")?.feature).toBe("CRO Copilot");
    expect(d.computedInSkout.map((c) => c.feature)).toEqual(expect.arrayContaining(["Deal health", "Forecast", "GTM learning"]));
  });
});
