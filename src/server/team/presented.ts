import { z } from "zod";
import type {
  IdentityConcern,
  LinkedIdentity,
  PresentedIdentity,
} from "@/shared/schemas/team.ts";

const text = z.string().min(1).optional().catch(undefined);
const claimsSchema = z.object({
  email: text,
  // Better Auth's own reading: a provider may send the claim as text, and only "true" is true.
  email_verified: z
    .union([z.literal(true), z.literal("true")])
    .optional()
    .catch(undefined),
  iss: text,
  name: text,
  preferred_username: text,
  sub: z
    .union([z.string().min(1), z.number().transform(String)])
    .optional()
    .catch(undefined),
});

/** The claims an id token holds, its signature not checked; none for one that is not kept or does not read. */
export function readIdToken(idToken: string | null | undefined) {
  try {
    const payload = Uint8Array.fromBase64(idToken?.split(".")[1] ?? "", {
      alphabet: "base64url",
    });
    return claimsSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
  } catch {
    // A token that does not read names nobody.
  }
}

/** The claims of the identity's latest sign-in; none when its token does not read or is another person's. */
export function claimsOf({
  idToken,
  subject,
}: Pick<LinkedIdentity, "idToken" | "subject">) {
  const claims = readIdToken(idToken);
  return claims?.sub === subject ? claims : undefined;
}

/** Who the provider says the identity is, and why an owner should look twice before trusting it with the account. */
export function presentedBy(
  identity: Pick<LinkedIdentity, "idToken" | "subject">,
  accountEmail: string,
  issuer: string | undefined
): PresentedIdentity {
  const claims = claimsOf(identity);
  const address = claims?.email;
  let concern: IdentityConcern | undefined;
  if (issuer && claims?.iss && claims.iss !== issuer) {
    concern = "other_provider";
  } else if (address === undefined) {
    concern = "address_unknown";
  } else if (address.toLowerCase() !== accountEmail.toLowerCase()) {
    concern = "other_address";
  } else if (!claims?.email_verified) {
    concern = "address_unverified";
  }
  return {
    address,
    concern,
    name: claims?.name ?? claims?.preferred_username,
    provider: claims?.iss,
  };
}
