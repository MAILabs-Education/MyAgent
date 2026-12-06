import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const project = fileURLToPath(new URL("../", import.meta.url));
const name = "Orbit";
const platform = "darwin";
const arch = "arm64";
const release = resolve(project, process.env.ORBIT_DESKTOP_PACKAGE_OUTPUT || "release-desktop");
const output = join(release, `${name}-${platform}-${arch}`);
const existingApp = join(output, `${name}.app`);
const { devDependencies } = JSON.parse(await readFile(join(project, "package.json"), "utf8"));
const identities = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
const fingerprints = (kind) => identities.split("\n")
  .filter((line) => line.includes(`"${kind}:`))
  .map((line) => line.match(/\b[A-F0-9]{40}\b/u)?.[0])
  .filter(Boolean)
  .sort();
const identity = process.env.ORBIT_MAC_SIGN_IDENTITY?.trim() ||
  fingerprints("Developer ID Application")[0] || fingerprints("Apple Development")[0] || "-";

function existingSigningRequirement() {
  if (!existsSync(existingApp)) return undefined;
  const { status, stdout, stderr } = spawnSync("/usr/bin/codesign", ["-d", "-r-", "-vv", existingApp], { encoding: "utf8" });
  if (status !== 0) throw new Error("Не удалось проверить подпись установленной сборки Orbit.");
  if (/^TeamIdentifier=not set$/m.test(stderr)) return undefined;
  const requirement = stdout.match(/^designated => (.+)$/m)?.[1];
  if (!requirement) throw new Error("Не удалось прочитать требование к подписи установленной сборки Orbit.");
  return requirement;
}

const previousRequirement = existingSigningRequirement();
if (identity === "-") {
  if (previousRequirement) throw new Error("Orbit сохранил установленную сборку. Для обновления используйте прежний сертификат вместо подписи ad hoc.");
  process.stderr.write("Orbit: используется ad hoc-подпись. После пересборки macOS может повторно запросить доступ к Связке ключей.\n");
}
await mkdir(release, { recursive: true });
const stage = await mkdtemp(join(release, ".orbit-package-"));
try {
  const paths = await packager({
    dir: join(project, "dist-desktop"),
    out: stage,
    name,
    appBundleId: "org.myagent.orbit",
    icon: join(project, "assets", "orbit.icns"),
    electronVersion: devDependencies.electron,
    platform,
    arch,
    prune: false,
    asar: false,
    osxSign: {
      identity,
      identityValidation: false,
      preAutoEntitlements: false,
      // Local builds keep the integration test harness available and need no timestamp server.
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
    },
    extendInfo: { LSMinimumSystemVersion: "15.0" },
  });
  for (const path of paths) {
    const stagedApp = join(path, `${name}.app`);
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", stagedApp]);
    // Keychain grants use the designated requirement and survive content changes that satisfy it.
    if (previousRequirement) {
      const { status } = spawnSync("/usr/bin/codesign", ["--verify", "--strict", `-R=${previousRequirement}`, stagedApp]);
      if (status !== 0) throw new Error("Orbit сохранил установленную сборку. Укажите её сертификат в ORBIT_MAC_SIGN_IDENTITY, чтобы сохранить доступ к Связке ключей.");
    }
    await rm(output, { recursive: true, force: true });
    await rename(path, output);
    process.stdout.write(existingApp + "\n");
  }
} finally {
  await rm(stage, { recursive: true, force: true });
}
