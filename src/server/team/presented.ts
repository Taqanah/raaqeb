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
  name: text,
  preferred_username: text,
  sub: text,
});

/** The claims of the identity's latest sign-in; none when its token is not kept, does not read, or is another person's. */
function claimsOf({ idToken, subject }: LinkedIdentity) {
  try {
    const payload = Uint8Array.fromBase64(idToken?.split(".")[1] ?? "", {
      alphabet: "base64url",
    });
    const claims = claimsSchema.parse(
      JSON.parse(new TextDecoder().decode(payload))
    );
    return claims.sub === subject ? claims : undefined;
  } catch {
    // A token that does not read names nobody.
  }
}

/** Who the provider says the identity is, and why an owner should look twice before trusting it with the account. */
export function presentedBy(
  identity: LinkedIdentity,
  accountEmail: string
): PresentedIdentity {
  const claims = claimsOf(identity);
  const address = claims?.email;
  let concern: IdentityConcern | undefined;
  if (address === undefined) {
    concern = "address_unknown";
  } else if (address.toLowerCase() !== accountEmail.toLowerCase()) {
    concern = "other_address";
  } else if (!claims?.email_verified) {
    concern = "address_unverified";
  }
  return { address, concern, name: claims?.name ?? claims?.preferred_username };
}
