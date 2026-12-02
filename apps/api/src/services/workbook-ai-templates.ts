import { inputDataType, type InputDataType } from "./workbook-cell-values.js";
import type { AiOutput } from "./workbook-ai.service.js";
import type { AI_TEMPLATES, ColumnShape } from "./workbook-v2-column-config.js";

/**
 * The starting points for an AI column (WB2-060; Workbooks PRD AI-4). A template is only a first draft of a column's
 * settings: once chosen, everything in it can be edited. Its slots are filled with the workbook's columns, so nobody
 * types a column reference; a slot with no obvious column stays marked for the person to fill with the column picker.
 */
type Slot = { key: string; label: string; names: string[]; types?: InputDataType[] };

interface Template {
  key: (typeof AI_TEMPLATES)[number];
  name: string;
  description: string;
  /** `[[slot]]` marks where a column goes. */
  prompt: string;
  slots: Slot[];
  output: AiOutput;
  webResearch: boolean;
}

const FIRST: Slot = { key: "name", label: "Person's name", names: ["firstname", "name", "fullname", "contactname"] };
const COMPANY: Slot = { key: "company", label: "Company", names: ["company", "companyname", "organisation", "organization", "account"] };
const DOMAIN: Slot = { key: "domain", label: "Company website", names: ["domain", "companydomain", "website", "companywebsite"], types: ["domain", "url"] };
const ABOUT: Slot = { key: "description", label: "Company description", names: ["description", "companydescription", "about"] };
const TITLE: Slot = { key: "title", label: "Job title", names: ["title", "jobtitle", "role", "position"] };

export const TEMPLATES: Template[] = [
  {
    key: "first_line",
    name: "Personalised first line",
    description: "A one-line opener for an email.",
    prompt: "Write a one-line opener for an email to [[name]] at [[company]], based on this description of the company: [[description]]. One sentence, no greeting.",
    slots: [FIRST, COMPANY, ABOUT],
    output: { type: "text" },
    webResearch: false,
  },
  {
    key: "icp_fit",
    name: "ICP fit",
    description: "Whether the company fits your ideal customer, and why.",
    prompt: "Our ideal customer is: B2B software companies with 20 to 500 employees (edit this). Does [[company]] fit? Their description: [[description]]. The contact's job title: [[title]].",
    slots: [COMPANY, ABOUT, TITLE],
    output: { type: "fields", fields: [{ name: "fit", type: "yes_no" }, { name: "reason", type: "text", description: "one sentence" }] },
    webResearch: false,
  },
  {
    key: "summarise_company",
    name: "Summarise company",
    description: "What the company does, in two sentences.",
    prompt: "In at most two sentences, say what [[company]] ([[domain]]) does and who buys from them.",
    slots: [COMPANY, DOMAIN],
    output: { type: "text" },
    webResearch: true,
  },
  {
    key: "classify_industry",
    name: "Classify industry",
    description: "Puts the company in one industry from your list.",
    prompt: "Which industry is [[company]] in? Their description: [[description]].",
    slots: [COMPANY, ABOUT],
    output: { type: "category", options: ["Software", "Financial services", "Healthcare", "Manufacturing", "Retail", "Professional services", "Education", "Other"] },
    webResearch: false,
  },
  {
    key: "tech_stack",
    name: "Extract tech stack from website",
    description: "Technologies the company's website and public pages show it uses.",
    prompt: "List the technologies that [[domain]] uses, as shown by its website, job posts or other public pages. Separate them with commas. Name only what a source shows.",
    slots: [DOMAIN],
    output: { type: "text" },
    webResearch: true,
  },
];

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The templates with a workbook's columns put into their slots where one is clearly meant. */
export function aiTemplates(columns: ReadonlyArray<ColumnShape>) {
  const readable = columns.filter((c) => c.type !== "action");
  const suggest = (slot: Slot): string | null => {
    for (const name of slot.names) {
      const named = readable.filter((c) => plain(c.name) === name);
      if (named.length === 1) return named[0]!.id;
    }
    const typed = slot.types ? readable.filter((c) => c.type === "input" && slot.types!.includes(inputDataType(c.config))) : [];
    return typed.length === 1 ? typed[0]!.id : null;
  };
  return TEMPLATES.map((template) => {
    const slots = template.slots.map((slot) => ({ key: slot.key, label: slot.label, columnId: suggest(slot) }));
    const prompt = template.prompt.replace(/\[\[(\w+)\]\]/g, (_whole, key: string) => {
      const slot = slots.find((s) => s.key === key)!;
      return slot.columnId ? `{{${slot.columnId}}}` : `[${slot.label}]`;
    });
    return {
      key: template.key,
      name: template.name,
      description: template.description,
      config: { prompt, output: template.output, webResearch: template.webResearch, template: template.key },
      slots,
      /** False while a slot still needs a column chosen. */
      ready: slots.every((s) => s.columnId !== null),
    };
  });
}
