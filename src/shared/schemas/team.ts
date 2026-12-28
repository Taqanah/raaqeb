/**
 * The team page's shapes (CONTEXT.md "Operator account", "Role",
 * "Invitation", "Deactivated"): the accounts and invitations it lists, what
 * it posts, and the refusals it words through the catalog (ADR-0004).
 */
import { z } from "zod";
import { type Role, roles } from "@/shared/domain/roles.ts";
import { passwordMaxLength, passwordMinLength } from "./auth.ts";
import type { AccountSettingsInput } from "./settings.ts";

export const roleSchema = z.enum(roles);

/** An operator account's name. Onboarding and accepting an invitation require one; the account page may clear it, and the email then stands for it. */
export const accountNameSchema = z.string().trim().max(100);

/** One operator account as storage holds it, without its credentials. */
export interface OperatorAccount {
  /** An authenticator app is in force: its first code was entered. */
  readonly app: boolean;
  readonly createdAt: number;
  readonly deactivatedAt: number | null;
  readonly email: string;
  readonly id: string;
  readonly lastSignInAt: number | null;
  /** Empty when the operator gave none; the email stands for it. */
  readonly name: string;
  readonly preferences: AccountSettingsInput;
  readonly role: Role;
  /** The second step is on for this account. */
  readonly secondStep: boolean;
}

/** One invitation, without its link: only the token's hash is kept. */
export interface Invitation {
  readonly createdAt: number;
  readonly email: string;
  readonly expiresAt: number;
  readonly id: string;
  /** The account that sent it, while it exists. */
  readonly invitedBy: string | null;
  readonly role: Role;
}

/** One signed-in browser of an account. */
export interface AccountSession {
  readonly createdAt: number;
  /** The request that is reading this list came from it. */
  readonly current: boolean;
  readonly expiresAt: number;
  readonly id: string;
  readonly ipAddress: string | null;
  /** Its last refresh, at most a day behind its use. */
  readonly updatedAt: number;
  readonly userAgent: string | null;
}

/** An identity at the provider that signs in as an account, as storage holds it. */
export interface LinkedIdentity {
  readonly accountId: string;
  /** The provider's token of its latest sign-in: it stays on the server. */
  readonly idToken: string | null;
  readonly linkedAt: number;
  /** Its id at the provider. */
  readonly subject: string;
  /** The provider had to say the account's address is verified for the link to be made; false when the database cannot tell. */
  readonly vouched: boolean;
}

/** Why an identity may not be the account holder's: its address is another one, not verified, or not known; or it was linked at the provider before this one, and signs in no more. */
export type IdentityConcern =
  | "address_unknown"
  | "address_unverified"
  | "other_address"
  | "other_provider";

/** Who the provider says an identity is, by its latest sign-in. */
export interface PresentedIdentity {
  readonly address: string | undefined;
  readonly concern: IdentityConcern | undefined;
  readonly name: string | undefined;
  /** The issuer it was linked at; none when its token does not say. */
  readonly provider: string | undefined;
}

/** One row of the team page's identities: the account it signs in as, and who it is at the provider. */
export interface TeamIdentity
  extends PresentedIdentity,
    Omit<LinkedIdentity, "idToken" | "vouched"> {
  readonly accountEmail: string;
  /** It is another owner's, so removing it asks for the signed-in operator's password. */
  readonly guarded: boolean;
  /** The signed-in operator would have no way left to sign in without it. */
  readonly lastWayIn: boolean;
  /** It signs in as the signed-in operator. */
  readonly self: boolean;
}

/** One row of the team page: an account, with what the signed-in operator may do to it. */
export interface TeamMember {
  readonly account: Omit<OperatorAccount, "preferences">;
  /** The roles the signed-in operator may give it; empty when they may not change it. */
  readonly assignable: readonly Role[];
  /** The signed-in operator may deactivate, reactivate and remove it. */
  readonly manageable: boolean;
  /** It is the signed-in operator's own. */
  readonly self: boolean;
}

/** What the team page shows. */
export interface TeamView {
  /** The identities linked to every account; an owner's alone to see. */
  readonly identities: readonly TeamIdentity[];
  /** The roles the signed-in operator may invite as. */
  readonly invitable: readonly Role[];
  readonly invitations: readonly (Invitation & {
    /** The inviting account's name, else its email; nothing once it is removed. */
    readonly invitedByName: string | undefined;
  })[];
  /** An email channel exists, so an invitation is emailed as well as shown. */
  readonly mail: boolean;
  readonly members: readonly TeamMember[];
  /** The signed-in operator may make another account an owner, in place of themselves or beside them. */
  readonly ownership: boolean;
}

export const inviteSchema = z.object({
  email: z.email().max(254),
  role: roleSchema,
});
export type InviteInput = z.infer<typeof inviteSchema>;

export const invitationIdSchema = z.object({ id: z.string().min(1) });
export const accountIdSchema = z.object({ id: z.string().min(1) });

/** Deactivating or removing an account; one that is an owner's asks for the signed-in operator's password, as taking the owner role does. */
export const accountActionSchema = z.object({
  id: z.string().min(1),
  password: z.string().max(passwordMaxLength).optional(),
});
export type AccountActionInput = z.infer<typeof accountActionSchema>;

/** Removing an identity from an account; another owner's asks for the signed-in operator's password. */
export const identityRemovalSchema = accountActionSchema.extend({
  subject: z.string().min(1),
});
export type IdentityRemovalInput = z.infer<typeof identityRemovalSchema>;

/** A change of an account's role; giving or taking the owner role asks for the signed-in operator's password. */
export const roleChangeSchema = z.object({
  id: z.string().min(1),
  password: z.string().max(passwordMaxLength).optional(),
  role: roleSchema,
});
export type RoleChangeInput = z.infer<typeof roleChangeSchema>;

/** Making another account the owner in place of the signed-in one, after the signed-in operator's password. */
export const ownershipTransferSchema = z.object({
  id: z.string().min(1),
  password: z.string().min(1).max(passwordMaxLength),
});
export type OwnershipTransferInput = z.infer<typeof ownershipTransferSchema>;

/** An invitation sent or sent again: its link, shown once for copying, and whether it was emailed too. */
export type InviteResult =
  | {
      readonly ok: true;
      readonly emailed: boolean;
      readonly link: string;
    }
  | {
      readonly ok: false;
      readonly reason: InviteRefusal;
    };

/**
 * Why an invitation was not sent: the input did not parse; the address has an account already; the
 * role is not one the signed-in operator may give; too many invitations went
 * out lately; no public address is stored for the link; it was revoked or
 * accepted meanwhile; or the server did not answer.
 */
export type InviteRefusal =
  | "invalid"
  | "already_member"
  | "not_allowed"
  | "too_many"
  | "no_address"
  | "not_found"
  | "unavailable";

export type TeamRefusal =
  /** It would leave the signed-in operator no way to sign in. */
  | "last_way_in"
  | "not_allowed"
  /** It is their own account: an owner hands ownership on first, so the install always has one. */
  | "self"
  | "wrong_password"
  | "too_many_attempts"
  | "not_found"
  | "unavailable";

export type TeamResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: TeamRefusal };

/** What the invitation page shows for its link: the address and role it offers, or that it is closed (used, revoked, expired or never one). */
export type InvitationView =
  | { readonly ok: true; readonly email: string; readonly role: Role }
  | { readonly ok: false; readonly reason: "closed" };

/** What the invitation page posts to accept: the token, the name and the new password. */
export const invitationAcceptSchema = z.object({
  name: accountNameSchema.pipe(z.string().min(1)),
  password: z.string().min(passwordMinLength).max(passwordMaxLength),
  token: z.string().min(1).max(200),
});
export type InvitationAcceptInput = z.infer<typeof invitationAcceptSchema>;

/** Why accepting did not sign in: the link is closed, the address has an account already, too many calls, or the server did not answer. */
export type InvitationAcceptFailure =
  | "closed"
  | "already_member"
  | "rate_limited"
  /** Single sign-on is required of the role: the invitation is accepted through the identity provider. */
  | "sso_required"
  | "unavailable";
