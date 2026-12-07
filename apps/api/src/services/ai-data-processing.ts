import { AI_RETENTION_DAYS } from "./ai-data-governance.service.js";
import { REDACTED_PURPOSES, resolveModel, type LlmPurpose } from "./llm-gateway.js";

/**
 * Phase F / review §10.3 — what each AI feature sends to the LLM provider, for a DPA or trust
 * page. Built from the same constants the gateway enforces (redaction set, model routing,
 * retention), so it cannot drift from what the code does.
 */
const PURPOSES: Record<LlmPurpose, { feature: string; dataSent: string[] }> = {
  copilot_chat: { feature: "Copilot chat", dataSent: ["the user's messages", "workspace figures (lists, sequences, credits)", "the record in focus: name, title, company, score, signals, latest reply (fenced as data)"] },
  email_generate: { feature: "AI email drafts", dataSent: ["prospect name, title, company", "the user's instructions"] },
  sequence_generate: { feature: "Sequence generation", dataSent: ["the user's description of the sequence"] },
  step_suggest: { feature: "Sequence step suggestions", dataSent: ["the sequence's steps and copy"] },
  reply_tag: { feature: "Reply tagging", dataSent: ["the reply's text (up to 2,000 characters, fenced as data)"] },
  ooo_detect: { feature: "Out-of-office return dates", dataSent: ["the auto-reply's text"] },
  budget_freeze: { feature: "Budget-freeze detection", dataSent: ["the reply's text (fenced as data)"] },
  next_best_action: { feature: "Next best action", dataSent: ["CRM record: name, title, stage, recent activity subjects, open tasks, latest meeting summary", "score and signals", "latest reply (fenced as data)"] },
  call_notes: { feature: "Call notes extraction", dataSent: ["the call notes text"] },
  cops_rationale: { feature: "CustomerOps recommendation wording", dataSent: ["account health figures"] },
  enrichment_score: { feature: "ICP scoring", dataSent: ["title, seniority, industry, country, company size, domain, signal types"] },
  import_extract: { feature: "Contact extraction from imported files", dataSent: ["the uploaded file's text, including any contact details in it"] },
  linkedin_voice: { feature: "LinkedIn voice-note scripts", dataSent: ["prospect name, title, company, location", "the user's notes"] },
  nl_search: { feature: "Natural-language search", dataSent: ["the search the user typed"] },
  regional_intel: { feature: "Regional selling briefs", dataSent: ["country and industry"] },
  workbook_ai: { feature: "Workbook AI columns", dataSent: ["the column's prompt and the row values it references"] },
  automation_ai: { feature: "Workflow AI step", dataSent: ["the step's prompt and the prospect it names"] },
  account_brief: { feature: "Account briefs", dataSent: ["account name, industry, people's names and titles, open deals, activity subjects, signal types, latest replies (fenced as data)"] },
  workflow_draft: { feature: "Workflow drafts from words", dataSent: ["the user's description of the workflow"] },
  copilot_plan: { feature: "Copilot plans", dataSent: ["the user's goal", "names and ids of the workspace's lists, sequences and enrichment workbooks"] },
};

export function getAiDataProcessingDisclosure() {
  return {
    provider: { name: "OpenRouter", role: "LLM routing subprocessor", routesTo: "the model configured per feature (default openai/gpt-4o-mini)" },
    promptStorage: "Skout does not store prompts or completions; it records metering only (feature, model, tokens, cost, latency).",
    untrustedContent: "Email and web text is fenced as data and the model is told not to follow instructions inside it.",
    redaction: "For features marked redacted, email addresses and phone numbers are replaced before the prompt is sent.",
    retentionDays: AI_RETENTION_DAYS,
    features: (Object.keys(PURPOSES) as LlmPurpose[]).map((purpose) => ({
      purpose,
      feature: PURPOSES[purpose].feature,
      model: resolveModel(purpose),
      dataSent: PURPOSES[purpose].dataSent,
      emailsAndPhonesRedacted: REDACTED_PURPOSES.has(purpose),
    })),
  };
}
