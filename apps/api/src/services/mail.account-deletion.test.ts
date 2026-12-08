import { describe, expect, it } from "vitest";
import { buildDeletionApprovedEmail } from "./mail.service.js";

describe("buildDeletionApprovedEmail", () => {
  it("says cancelling won't move workspace ownership back", () => {
    const mail = buildDeletionApprovedEmail({
      to: "someone@example.test",
      executeAfter: new Date("2026-12-22T10:00:00Z"),
      cancelUrl: "https://app.example.test/settings/account",
    });
    const sentence = "Ownership of your workspaces has already moved to a teammate; cancelling won't move it back.";
    expect(mail.text).toContain(sentence);
    expect(mail.html).toContain("cancelling won");
    expect(mail.text).toContain("https://app.example.test/settings/account");
  });

  it("leaves the sentence out when no workspace changed hands", () => {
    const mail = buildDeletionApprovedEmail({
      to: "someone@example.test",
      executeAfter: new Date("2026-12-22T10:00:00Z"),
      cancelUrl: "https://app.example.test/settings/account",
      ownershipMoved: false,
    });
    expect(mail.text).not.toContain("cancelling won't move it back");
  });
});
