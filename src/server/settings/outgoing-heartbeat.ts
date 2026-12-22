/**
 * A secret: its path holds the receiver's token. It does not travel in an export, since a copy that
 * sent it would hide that the original stopped.
 */
import { z } from "zod";
import { decrypt, encrypt, type InstallKey } from "@/server/boot/installkey.ts";
import { error as logError } from "@/server/log.ts";
import { defineSetting, type Setting } from "@/server/storage/settings.ts";
import type { Storage } from "@/server/storage/storage.ts";

/** The URL, sealed. */
export const outgoingHeartbeatUrl: Setting<string> = defineSetting(
  "outgoing_heartbeat_url",
  z.string()
);

/** Seals and stores the URL, or forgets it. */
export async function saveOutgoingHeartbeat(
  storage: Pick<Storage, "settings">,
  key: InstallKey,
  url: string | null
): Promise<void> {
  if (url === null) {
    await storage.settings.remove(outgoingHeartbeatUrl);
    return;
  }
  await storage.settings.set(outgoingHeartbeatUrl, await encrypt(key, url));
}

/** The URL in clear; nothing when none is stored, or when the stored one cannot be opened with this install key, which is logged. Throws when the database does not answer. */
export async function readOutgoingHeartbeat(
  storage: Pick<Storage, "settings">,
  key: InstallKey
): Promise<string | undefined> {
  const sealed = await storage.settings.get(outgoingHeartbeatUrl);
  if (sealed === undefined) {
    return;
  }
  const url = await decrypt(key, sealed);
  if (url === undefined) {
    logError(
      "the outgoing heartbeat's URL cannot be opened with this install key; type it again in the general settings"
    );
  }
  return url;
}
