/**
 * The management API's words for a refused input, in English whatever the install language. The
 * catalog is loaded on the first refusal.
 */
import { loadCatalog } from "@/server/settings/language.ts";
import type { ApiError } from "@/shared/api/records.ts";
import { createMessages } from "@/shared/i18n/messages.ts";
import { ruleMessages } from "@/shared/schemas/broken-rule.ts";
import type { Issue } from "@/shared/schemas/issue.ts";
import { sentName } from "@/shared/schemas/rule.ts";

export async function wordedIssues(
  issues: readonly Issue[]
): Promise<NonNullable<ApiError["issues"]>> {
  const messages = createMessages("en", await loadCatalog("en"));
  return issues.map(({ code, id = ruleMessages[code], path, values }) => ({
    code,
    message: messages._(id, values),
    path: path.map((part) =>
      typeof part === "string" ? sentName(part) : part
    ),
  }));
}
