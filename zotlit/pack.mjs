import {
  cpSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { execFileSync } from "child_process";
import { join } from "path";

const root = join(import.meta.dirname, "..");
const buildDir = join(root, "build/zotlit");
const packageDir = join(root, "build/zotlit-package");
const BROWSER_PLATFORM =
  /\buserAgent(?:Data)?\b|\bnavigator\.platform\b|\{[^{}]*\bplatform\b[^{}]*\}\s*=\s*navigator\b/;

const run = (command, ...args) =>
  execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
const git = (...args) => run("git", ...args);

if (git("status", "--porcelain")) {
  throw new Error("Commit your changes first: the package names its commit.");
}
for (const file of globSync("*.mjs", { cwd: buildDir })) {
  if (BROWSER_PLATFORM.test(readFileSync(join(buildDir, file), "utf8"))) {
    throw new Error(
      `${file} reads the platform from navigator, which reports a Mac on an iPad. Read FeatureTest.platform in the ZOTLIT build.`
    );
  }
}

const tag = git("describe", "--tags", "--match", "v*-zotlit.*");
const upstreamTag = tag.slice(0, tag.indexOf("-zotlit."));
if (!git("tag", "--list", upstreamTag)) {
  const ref = `refs/tags/${upstreamTag}`;
  git(
    "fetch",
    "--no-tags",
    "https://github.com/mozilla/pdf.js",
    `${ref}:${ref}`
  );
}
const provenance = {
  fork: "https://github.com/aidenlx/pdf.js-zotlit",
  tag,
  commit: git("rev-parse", "HEAD"),
  upstreamTag,
  patches: git("log", "--reverse", "--format=%H %s", `${upstreamTag}..HEAD`)
    .split("\n")
    .map(line => ({ sha: line.slice(0, 40), subject: line.slice(41) })),
  modifiedFiles: git("diff", "--name-only", upstreamTag, "HEAD").split("\n"),
};
const manifest = {
  ...JSON.parse(readFileSync(join(root, "zotlit/package.json"), "utf8")),
  version: tag.slice(1),
};

rmSync(packageDir, { recursive: true, force: true });
mkdirSync(packageDir, { recursive: true });
cpSync(buildDir, join(packageDir, "dist"), { recursive: true });
cpSync(join(root, "LICENSE"), join(packageDir, "LICENSE"));
cpSync(join(root, "zotlit/README.md"), join(packageDir, "README.md"));
for (const [name, content] of Object.entries({
  "package.json": manifest,
  "provenance.json": provenance,
})) {
  writeFileSync(
    join(packageDir, name),
    `${JSON.stringify(content, null, 2)}\n`
  );
}
run("npm", "pack", packageDir, "--pack-destination", join(root, "build"));
cpSync(
  join(root, `build/zotlit-pdfjs-${manifest.version}.tgz`),
  join(root, "build/pdfjs.tgz")
);
console.log(`build/pdfjs.tgz: ${tag} (${provenance.commit})`);
