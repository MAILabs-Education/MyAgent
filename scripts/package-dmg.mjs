import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(await readFile(join(project, "package.json"), "utf8"));
const release = join(project, "release-desktop");
const filename = `Orbit-${version}-macos-arm64.dmg`;

await mkdir(release, { recursive: true });
const stage = await mkdtemp(join(release, ".orbit-dmg-"));
try {
  const packageOutput = join(stage, "package");
  execFileSync(process.execPath, [join(project, "scripts", "package-desktop.mjs")], {
    cwd: project,
    env: { ...process.env, ORBIT_DESKTOP_PACKAGE_OUTPUT: packageOutput },
    stdio: "inherit",
  });

  const volume = join(stage, "volume");
  await mkdir(volume);
  await rename(join(packageOutput, "Orbit-darwin-arm64", "Orbit.app"), join(volume, "Orbit.app"));
  await symlink("/Applications", join(volume, "Applications"));

  const image = join(stage, filename);
  execFileSync("/usr/bin/hdiutil", ["create", "-volname", "Orbit", "-srcfolder", volume, "-format", "UDZO", image], {
    stdio: "inherit",
  });
  execFileSync("/usr/bin/hdiutil", ["verify", image], { stdio: "inherit" });
  const checksum = execFileSync("/usr/bin/shasum", ["-a", "256", filename], { cwd: stage, encoding: "utf8" });
  await writeFile(`${image}.sha256`, checksum);
  await rename(image, join(release, filename));
  await rename(`${image}.sha256`, join(release, `${filename}.sha256`));
  process.stdout.write(`${join(release, filename)}\n`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
