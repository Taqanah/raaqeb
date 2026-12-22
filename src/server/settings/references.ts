/** The two or three IP addresses asked whether the install's own network works (ADR-0012); empty until the operator names them. */
import { z } from "zod";
import { defineSetting, type Setting } from "@/server/storage/settings.ts";

export const referenceAddresses: Setting<string[]> = defineSetting(
  "reference_addresses",
  z.array(z.string())
);

/** Those that have answered, kept so an install that starts without a network knows whose silence says so. */
export const referencesCounted: Setting<string[]> = defineSetting(
  "reference_addresses_counted",
  z.array(z.string())
);
