import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function readLayoutFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    assert.ok(info.isFile() && info.size <= 2 * 1024 * 1024, "Неожиданный файл в хранилище раскладок.");
    return await file.readFile();
  } finally { await file.close(); }
}

export async function readLayoutFiles(directory) {
  const files = new Map();
  const info = await lstat(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return files;
  assert.ok(info.isDirectory(), "Хранилище раскладок должно быть обычной папкой.");
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name)) {
      files.set(entry.name, await readLayoutFile(join(directory, entry.name)));
    }
  }
  return files;
}

export function changedLayoutFiles(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter((name) =>
    !before.has(name) || !after.has(name) || !before.get(name).equals(after.get(name)));
}

export async function restoreLayoutFile(directory, initial, baseline, testWrite) {
  const current = await readLayoutFiles(directory);
  if (!testWrite) {
    assert.equal(changedLayoutFiles(baseline, current).length, 0,
      "Появилось неподтверждённое изменение в хранилище раскладок. Файлы оставлены без восстановления.");
    return;
  }
  const delta = changedLayoutFiles(initial, current);
  assert.ok(delta.length === 1 && delta[0] === testWrite.name && current.get(testWrite.name)?.equals(testWrite.bytes),
    "Хранилище раскладок изменилось вне теста. Файлы оставлены без восстановления.");
  const path = join(directory, testWrite.name);
  const original = initial.get(testWrite.name);
  const confirmTestBytes = async () => {
    assert.ok((await readLayoutFile(path)).equals(testWrite.bytes), "Раскладка изменилась перед восстановлением.");
  };
  if (!original) {
    await confirmTestBytes();
    await rm(path);
  } else {
    const temporary = join(directory, ".orbit-layout-live-restore-" + randomUUID());
    try {
      await writeFile(temporary, original, { flag: "wx", mode: 0o600 });
      await confirmTestBytes();
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  assert.equal(changedLayoutFiles(initial, await readLayoutFiles(directory)).length, 0,
    "Не удалось восстановить исходное хранилище раскладок байт в байт.");
}
