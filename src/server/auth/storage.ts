import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountProfile, TokenSet } from "./provider.js";

export type Registration = {
  id: string;
  clientId: string;
  subject: string;
  profile: AccountProfile;
  tokens?: TokenSet;
  planAcknowledged?: boolean;
};

export type StoredAuth = {
  hostId: string;
  registrations: Registration[];
  session?: { accountId: string; digest: string; expiresAt: number };
};

export async function openAuthStorage(dataDir: string) {
  const dir = join(dataDir, "auth");
  const filename = join(dir, "credentials.json");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);

  async function save(auth: StoredAuth) {
    const tmp = join(dir, randomUUID() + ".tmp");
    try {
      await writeFile(tmp, JSON.stringify(auth), { mode: 0o600, flag: "wx" });
      await rename(tmp, filename);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  let initial: StoredAuth;
  try {
    await chmod(filename, 0o600);
    initial = JSON.parse(await readFile(filename, "utf8")) as StoredAuth;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Не удалось открыть локальное хранилище авторизации Orbit.");
    }
    initial = { hostId: "urn:uuid:" + randomUUID(), registrations: [] };
    await save(initial);
  }
  if (!initial.hostId || !Array.isArray(initial.registrations)) {
    throw new Error("Локальное хранилище авторизации Orbit повреждено.");
  }
  return { initial, save };
}
