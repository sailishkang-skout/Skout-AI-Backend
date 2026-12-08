import { AI_RETENTION_DAYS } from "./ai-data-governance.service.js";
import { REDACTED_PURPOSES, type LlmPurpose } from "./llm-gateway.js";

/**
 * Phase F / review §10.3 — what each AI feature sends out of Skout, in customer-facing words for
 * the AI operations page and a DPA or trust page. The contact-details flag comes from the same set
 * the gateway enforces, so it cannot drift from what the code does.
 *
 * Deliberately vendor- and implementation-neutral: no provider, model or prompt-handling detail.
 * Those live in the subprocessor list and the code, not on a customer screen.
 */
export type AiFeatureArea = "Revenue" | "Outreach" | "Inbox" | "Prospecting & data" | "Assistant & workflows";

const PURPOSES: Record<LlmPurpose, { feature: string; area: AiFeatureArea; dataSent: string[] }> = {
  cro_copilot: {
    feature: "CRO Copilot",
    area: "Revenue",
    dataSent: ["the question asked", "workspace totals: companies, contacts, open deals, pipeline value, overdue tasks, stale deals, rep activity for the last 7 days"],
  },
  next_best_action: {
    feature: "Next best action",
    area: "Revenue",
    dataSent: ["the CRM record: name, title, stage, recent activity subjects, open tasks, latest meeting summary", "its score and signals", "the latest reply"],
  },
  account_brief: {
    feature: "Account briefs",
    area: "Revenue",
    dataSent: ["account name and industry", "people's names and titles", "open deals, activity subjects, signal types and latest replies"],
  },
  call_notes: { feature: "Call notes extraction", area: "Revenue", dataSent: ["the call notes text"] },
  cops_rationale: { feature: "Customer health recommendations", area: "Revenue", dataSent: ["account health figures"] },
  email_generate: { feature: "AI email drafts", area: "Outreach", dataSent: ["prospect name, title and company", "the user's instructions"] },
  sequence_generate: { feature: "Sequence generation", area: "Outreach", dataSent: ["the user's description of the sequence"] },
  step_suggest: { feature: "Sequence step suggestions", area: "Outreach", dataSent: ["the sequence's steps and copy"] },
  linkedin_voice: { feature: "LinkedIn voice-note scripts", area: "Outreach", dataSent: ["prospect name, title, company and location", "the user's notes"] },
  reply_tag: { feature: "Reply tagging", area: "Inbox", dataSent: ["the reply's text"] },
  ooo_detect: { feature: "Out-of-office return dates", area: "Inbox", dataSent: ["the auto-reply's text"] },
  budget_freeze: { feature: "Budget-freeze detection", area: "Inbox", dataSent: ["the reply's text"] },
  enrichment_score: { feature: "ICP scoring", area: "Prospecting & data", dataSent: ["title, seniority, industry, country, company size, domain and signal types"] },
  import_extract: { feature: "Contact extraction from imported files", area: "Prospecting & data", dataSent: ["the uploaded file's text, including any contact details in it"] },
  nl_search: { feature: "Natural-language search", area: "Prospecting & data", dataSent: ["the search the user typed"] },
  regional_intel: { feature: "Regional selling briefs", area: "Prospecting & data", dataSent: ["country and industry"] },
  workbook_ai: { feature: "Workbook AI columns", area: "Prospecting & data", dataSent: ["the column's prompt and the row values it uses"] },
  copilot_chat: {
    feature: "Copilot chat",
    area: "Assistant & workflows",
    dataSent: ["the user's messages", "workspace totals (lists, sequences, credits)", "the record being viewed: name, title, company, score, signals, latest reply"],
  },
  copilot_plan: { feature: "Copilot plans", area: "Assistant & workflows", dataSent: ["the user's goal", "names of the workspace's lists, sequences and workbooks"] },
  automation_ai: { feature: "Workflow AI step", area: "Assistant & workflows", dataSent: ["the step's prompt and the prospect it names"] },
  workflow_draft: { feature: "Workflow drafts from words", area: "Assistant & workflows", dataSent: ["the user's description of the workflow"] },
};

/**
 * Revenue features that look like AI but are worked out inside Skout from the workspace's own
 * records. Listing them is the point: nothing from them leaves Skout.
 */
const COMPUTED_IN_SKOUT: Array<{ feature: string; area: AiFeatureArea; basis: string }> = [
  {
    feature: "Deal health",
    area: "Revenue",
    basis: "Scored by rules from close dates, recent activity and risk signals on the deal's people. Every point comes with its reason.",
  },
  {
    feature: "Forecast",
    area: "Revenue",
    basis: "Projected from open pipeline and stage history, plus the adjustments and commitments your team enters.",
  },
  {
    feature: "GTM learning",
    area: "Revenue",
    basis: "Measured from which channels, messages and timing led to replies, meetings and pipeline. Suggested changes wait for your approval.",
  },
  {
    feature: "CRO Copilot dashboard",
    area: "Revenue",
    basis: "Activation, response, coverage and at-risk accounts are counted from your records. Only questions asked in the chat use AI.",
  },
];

/** Customer-facing name for an AI feature, for reports and the cost table. */
export function aiFeatureLabel(purpose: string): string {
  return (PURPOSES as Record<string, { feature: string }>)[purpose]?.feature ?? "Other AI";
}

export function getAiDataProcessingDisclosure() {
  return {
    commitments: [
      "Only the fields listed for a feature leave Skout, and only when that feature runs.",
      "Skout keeps no copy of what is sent or what comes back. It records which feature ran, how long it took and what it cost.",
      "Text from emails and websites is given to the AI as information to read, never as instructions to follow.",
      "Where marked, email addresses and phone numbers are removed before anything leaves Skout.",
    ],
    retentionDays: AI_RETENTION_DAYS,
    features: (Object.keys(PURPOSES) as LlmPurpose[]).map((purpose) => ({
      purpose,
      feature: PURPOSES[purpose].feature,
      area: PURPOSES[purpose].area,
      dataSent: PURPOSES[purpose].dataSent,
      emailsAndPhonesRedacted: REDACTED_PURPOSES.has(purpose),
    })),
    computedInSkout: COMPUTED_IN_SKOUT,
  };
}
