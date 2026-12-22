import { afterEach, describe, expect, test } from "bun:test";
import { secondStepRequired } from "@/server/auth/second-step.ts";
import type { Operator } from "@/server/auth/session.ts";
import { runSql, scratchDatabase } from "@/server/storage/fixture.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import type { Role } from "@/shared/domain/roles.ts";
import {
  createApiKey,
  hashApiKey,
  newApiKeySecret,
  readApiKeys,
  revokeApiKey,
} from "./keys.ts";

let open: { storage: Storage; cleanup: () => Promise<void> } | undefined;

async function storage(): Promise<{
  store: Storage;
  location: DatabaseLocation;
}> {
  const scratch = await scratchDatabase();
  const opened = await openStorage(scratch.location);
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  open = { cleanup: scratch.cleanup, storage: opened.storage };
  return { location: scratch.location, store: opened.storage };
}

afterEach(async () => {
  if (open) {
    await open.storage.close();
    await open.cleanup();
    open = undefined;
  }
});

/** An account row as Better Auth writes it, and the operator its session would name. */
async function operator(
  location: DatabaseLocation,
  id: string,
  role: Role
): Promise<Operator> {
  await runSql(
    location,
    "INSERT INTO auth_user (id, name, email, email_verified, two_factor_enabled, role, created_at, updated_at) VALUES (?, ?, ?, 0, 0, ?, 1000, 1000)",
    [id, `name ${id}`, `${id}@example.com`, role]
  );
  return {
    email: `${id}@example.com`,
    id,
    name: `name ${id}`,
    preferences: {},
    role,
    secondStep: false,
    sessionId: `session-${id}`,
    signedInWith: "password",
  };
}

const day = 86_400_000;
const secretShape = /^rqk_[A-Za-z0-9_-]{43}$/;
const hexDigest = /^[0-9a-f]{64}$/;

describe("a new API key", () => {
  test("is a fresh secret each time, behind a prefix a secret scanner can name", () => {
    const first = newApiKeySecret();
    expect(first).toMatch(secretShape);
    expect(newApiKeySecret()).not.toBe(first);
  });

  test("is shown once, and storage keeps only its secret's SHA-256", async () => {
    const { location, store } = await storage();
    const owner = await operator(location, "a", "owner");
    const made = await createApiKey(
      store,
      owner,
      { agent: false, expiresInDays: 30, name: "deploy", role: "editor" },
      1000
    );
    if (!made.ok) {
      throw new Error(made.reason);
    }
    expect(made.secret).toMatch(secretShape);
    expect(made.key).toMatchObject({
      account: { id: "a", role: "owner" },
      createdAt: 1000,
      expiresAt: 1000 + 30 * day,
      name: "deploy",
      role: "editor",
    });
    const [row] = await runSql(location, "SELECT token_hash FROM api_keys");
    expect(row?.token_hash).toBe(hashApiKey(made.secret));
    expect(hashApiKey(made.secret)).toMatch(hexDigest);
  });

  test("with no lifetime never expires", async () => {
    const { location, store } = await storage();
    const owner = await operator(location, "a", "owner");
    const made = await createApiKey(
      store,
      owner,
      { agent: false, expiresInDays: null, name: "ci", role: "viewer" },
      1000
    );
    expect(made.ok && made.key.expiresAt).toBeNull();
  });

  test("may carry the account's role or one below it, never one above", async () => {
    const { location, store } = await storage();
    const editor = await operator(location, "e", "editor");
    const input = { agent: false, expiresInDays: null, name: "ci" } as const;
    expect(
      (await createApiKey(store, editor, { ...input, role: "editor" }, 1000)).ok
    ).toBe(true);
    expect(
      await createApiKey(store, editor, { ...input, role: "admin" }, 1000)
    ).toEqual({ ok: false, reason: "role" });
    expect(
      await createApiKey(store, editor, { ...input, role: "owner" }, 1000)
    ).toEqual({ ok: false, reason: "role" });
    expect(await store.apiKeys.list()).toHaveLength(1);
  });
});

describe("the keys of one account", () => {
  test("stop at 50 that have not expired: the next is refused until one is revoked or expires, and another account still makes its own", async () => {
    const { location, store } = await storage();
    const viewer = await operator(location, "v", "viewer");
    const other = await operator(location, "o", "viewer");
    const input = { name: "ci", role: "viewer" } as const;
    const make = async (who: Operator, days: 7 | null, now: number) => {
      const made = await createApiKey(
        store,
        who,
        { ...input, agent: false, expiresInDays: days },
        now
      );
      return made.ok ? made.key.id : made.reason;
    };
    const first = await make(viewer, 7, 1000);
    for (let made = 2; made <= 49; made += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each key is counted before the next is asked for
      await make(viewer, null, 1000);
    }
    const fiftieth = await make(viewer, null, 1000);
    expect((await store.apiKeys.ofAccount("v")).map((one) => one.id)).toContain(
      fiftieth
    );
    expect(await make(viewer, null, 1000)).toBe("full");
    expect(await store.apiKeys.ofAccount("v")).toHaveLength(50);
    expect(await make(other, null, 1000)).not.toBe("full");

    await revokeApiKey(store, viewer, fiftieth);
    expect(await make(viewer, null, 1000)).not.toBe("full");
    expect(await make(viewer, null, 1000)).toBe("full");
    // The first one expires: it stays listed and no longer counts.
    expect(await make(viewer, null, 1000 + 7 * day)).not.toBe("full");
    expect(await make(viewer, null, 1000 + 7 * day)).toBe("full");
    const all = await store.apiKeys.ofAccount("v");
    expect(all.map((one) => one.id)).toContain(first);
    expect(all).toHaveLength(51);
  });
});

describe("the keys page", () => {
  test("shows an operator their own keys and the roles a new one may carry, and no one else's to a role that does not manage the team", async () => {
    const { location, store } = await storage();
    const admin = await operator(location, "a", "admin");
    const editor = await operator(location, "e", "editor");
    const input = { agent: false, expiresInDays: null, name: "ci" } as const;
    await createApiKey(store, admin, { ...input, role: "admin" }, 1000);
    await createApiKey(store, editor, { ...input, role: "viewer" }, 2000);
    const seen = await readApiKeys(store, editor);
    if (!seen.ok) {
      throw new Error(seen.reason);
    }
    expect(seen.own.map((one) => one.account.id)).toEqual(["e"]);
    expect(seen.others).toBeUndefined();
    expect(seen.revocable).toEqual([]);
    expect(seen.roles).toEqual(["editor", "responder", "viewer"]);
  });

  test("shows an operator who manages the team the keys of the other accounts, never their own twice, those of accounts they manage revocable", async () => {
    const { location, store } = await storage();
    const owner = await operator(location, "o", "owner");
    const admin = await operator(location, "a", "admin");
    const editor = await operator(location, "e", "editor");
    const input = { agent: false, expiresInDays: null, name: "ci" } as const;
    const ownerKey = await createApiKey(
      store,
      owner,
      { ...input, role: "owner" },
      1000
    );
    const editorKey = await createApiKey(
      store,
      editor,
      { ...input, role: "editor" },
      2000
    );
    const adminKey = await createApiKey(
      store,
      admin,
      { ...input, role: "viewer" },
      3000
    );
    const seen = await readApiKeys(store, admin);
    if (!(seen.ok && ownerKey.ok && editorKey.ok && adminKey.ok)) {
      throw new Error("not made");
    }
    expect(seen.own.map((one) => one.id)).toEqual([adminKey.key.id]);
    expect(seen.others?.map((one) => one.id)).toEqual([
      editorKey.key.id,
      ownerKey.key.id,
    ]);
    expect(seen.revocable).toEqual([editorKey.key.id]);
    const byOwner = await readApiKeys(store, owner);
    expect(byOwner.ok && byOwner.own.map((one) => one.id)).toEqual([
      ownerKey.key.id,
    ]);
    expect(byOwner.ok && byOwner.revocable.toSorted()).toEqual(
      [adminKey.key.id, editorKey.key.id].toSorted()
    );
  });

  test("shows no one else's keys to an admin who owes the second step an owner requires", async () => {
    const { location, store } = await storage();
    const admin = await operator(location, "a", "admin");
    await store.settings.set(secondStepRequired, true);
    const seen = await readApiKeys(store, admin);
    expect(seen.ok && seen.others).toBeUndefined();
  });
});

describe("revoking a key", () => {
  test("an admin who owes the second step an owner requires revokes their own key and no one else's", async () => {
    const { location, store } = await storage();
    const admin = await operator(location, "a", "admin");
    const editor = await operator(location, "e", "editor");
    const input = {
      agent: false,
      expiresInDays: null,
      name: "ci",
      role: "viewer",
    } as const;
    const own = await createApiKey(store, admin, input, 1000);
    const other = await createApiKey(store, editor, input, 1000);
    if (!(own.ok && other.ok)) {
      throw new Error("not made");
    }
    await store.settings.set(secondStepRequired, true);
    expect(await revokeApiKey(store, admin, other.key.id)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await revokeApiKey(store, admin, own.key.id)).toEqual({ ok: true });
  });

  test("an operator revokes their own; it stops at once", async () => {
    const { location, store } = await storage();
    const viewer = await operator(location, "v", "viewer");
    const made = await createApiKey(
      store,
      viewer,
      { agent: false, expiresInDays: null, name: "ci", role: "viewer" },
      1000
    );
    if (!made.ok) {
      throw new Error(made.reason);
    }
    expect(await revokeApiKey(store, viewer, made.key.id)).toEqual({
      ok: true,
    });
    expect(await store.apiKeys.open(hashApiKey(made.secret), 2000)).toBe(
      undefined
    );
    expect(await revokeApiKey(store, viewer, made.key.id)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("an admin revokes a key of an account they manage, never an owner's; a role that does not manage the team, no one else's", async () => {
    const { location, store } = await storage();
    const owner = await operator(location, "o", "owner");
    const admin = await operator(location, "a", "admin");
    const editor = await operator(location, "e", "editor");
    const other = await operator(location, "f", "editor");
    const input = { agent: false, expiresInDays: null, name: "ci" } as const;
    const ownerKey = await createApiKey(
      store,
      owner,
      { ...input, role: "viewer" },
      1000
    );
    const editorKey = await createApiKey(
      store,
      editor,
      { ...input, role: "viewer" },
      1000
    );
    if (!(ownerKey.ok && editorKey.ok)) {
      throw new Error("not made");
    }
    const refused = { ok: false, reason: "not_found" } as const;
    expect(await revokeApiKey(store, other, editorKey.key.id)).toEqual(refused);
    expect(await revokeApiKey(store, admin, ownerKey.key.id)).toEqual(refused);
    expect(await revokeApiKey(store, admin, editorKey.key.id)).toEqual({
      ok: true,
    });
    expect(await revokeApiKey(store, owner, ownerKey.key.id)).toEqual({
      ok: true,
    });
    expect(await store.apiKeys.list()).toEqual([]);
  });
});

describe("a database that cannot answer", () => {
  test("makes, lists and revokes no key, and says so rather than throwing", async () => {
    const { location, store } = await storage();
    const owner = await operator(location, "a", "owner");
    await store.close();
    const unavailable = { ok: false, reason: "unavailable" } as const;
    expect(
      await createApiKey(
        store,
        owner,
        { agent: false, expiresInDays: null, name: "ci", role: "viewer" },
        1000
      )
    ).toEqual(unavailable);
    expect(await readApiKeys(store, owner)).toEqual(unavailable);
    expect(await revokeApiKey(store, owner, "k1")).toEqual(unavailable);
    // Closed already: only the scratch files are left to remove.
    await open?.cleanup();
    open = undefined;
  });
});
