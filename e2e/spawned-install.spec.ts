// The install a spec starts for itself, on a machine where other checkouts
// run their suites beside it and take ports of their own.

import { publicAddress } from "@/server/settings/address.ts";
import { expect, test } from "./support/fixtures.ts";
import { spawnInstall } from "./support/spawn.ts";

test("an install whose port is taken while it is seeded: starts on another one", async () => {
  let stranger: Bun.Server<undefined> | undefined;
  const install = await spawnInstall({
    account: true,
    records: async (storage) => {
      const { port } = new URL(
        (await storage.settings.get(publicAddress)) ?? ""
      );
      stranger ??= Bun.serve({
        fetch: () => new Response("another process"),
        port: Number(port),
      });
    },
  });
  try {
    expect(stranger?.port).toBeGreaterThan(0);
    const answer = await fetch(`${install.origin}/api/v1/channels`, {
      body: "{}",
      method: "POST",
    });
    expect(answer.status).toBe(401);
  } finally {
    await install.stop();
    await stranger?.stop(true);
  }
});
