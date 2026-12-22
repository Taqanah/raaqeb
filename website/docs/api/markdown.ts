/**
 * The API reference in a page's Markdown copy. The management API's operations are a line each: written
 * out they took 320 KB beside 7 KB of prose, which no reader's context holds.
 */
// biome-ignore lint/suspicious/noDeprecatedImports: its replacement renders the page's own components as Markdown, which comes with Fumadocs 17
import type { PlaceholderData } from "fumadocs-core/mdx-plugins/remark-llms.runtime";
import { managementPrefix } from "@/shared/api/management.ts";
import { openApiDocument } from "@/shared/api/openapi.ts";
import { labelsFor } from "./labels.ts";
import {
  operationLines,
  operationMarkdown,
  webhookMarkdown,
} from "./reference.ts";

function attribute({ attributes, name }: PlaceholderData, key: string): string {
  const value = attributes[key];
  if (typeof value !== "string") {
    throw new Error(`<${name}> needs a ${key} written as a string`);
  }
  return value;
}

/** The placeholders' Markdown for a page in `locale`, its labels in that language. */
export function apiMarkdownFor(locale: string | undefined) {
  const labels = labelsFor(locale);
  return {
    ApiOperation: (data: PlaceholderData) => {
      const path = attribute(data, "path");
      return path.startsWith(managementPrefix)
        ? operationLines(openApiDocument(), path)
        : operationMarkdown(openApiDocument(), path, labels);
    },
    ApiWebhook: (data: PlaceholderData) =>
      webhookMarkdown(openApiDocument(), attribute(data, "name"), labels),
  };
}
