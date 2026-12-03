import { replyTaggingSuite } from "./suites/reply-tagging.js";
import type { EvalSuite } from "./types.js";

/** R17 — every offline AI eval suite. Add new suites here. */
export const SUITES: EvalSuite[] = [replyTaggingSuite];
