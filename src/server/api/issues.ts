/**
 * The management API's words for a refused input: each issue's code
 * (shared/schemas/broken-rule.ts), its place, and its rule's catalog message in
 * English, whatever the install language. The catalog is loaded on the first
 * refusal.
 */
import { loadCatalog } from "@/server/settings/language.ts";
import type { ApiError } from "@/shared/api/records.ts";
import { createMessages } from "@/shared/i18n/messages.ts";
import { ruleMessages } from "@/shared/schemas/broken-rule.ts";
import type { Issue } from "@/shared/schemas/issue.ts";

export async function wordedIssues(
  issues: readonly Issue[]
): Promise<NonNullable<ApiError["issues"]>> {
  const messages = createMessages("en", await loadCatalog("en"));
  return issues.map(({ code, id = ruleMessages[code], path, values }) => ({
    code,
    message: messages._(id, values),
    path: [...path],
  }));
}
