import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TableCell } from "./table.tsx";

const tag = /<[^>]*>/g;

test("a cell's label and its value stay two words, so their Arabic letters never join", () => {
  const html = renderToStaticMarkup(
    <TableCell label="المراقبات">حالة يدوية</TableCell>
  );
  expect(html.replace(tag, "")).toBe("المراقبات حالة يدوية");
});
