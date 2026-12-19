import twPlugin from "bun-plugin-tailwind";
import type { BunPlugin } from "bun";
import { dirname, resolve } from "node:path";

const pkg = await Bun.file("./package.json").json() as { version?: string; name?: string };
const APP_VERSION = pkg.version ?? "0.0.0";

console.log(`🏗️  Building anpan-os binaries  (v${APP_VERSION})\n`);

await Bun.$`mkdir -p ./binaries`;

type BunCrossTarget =
  | "bun-linux-x64"
  | "bun-linux-arm64"
  | "bun-darwin-x64"
  | "bun-darwin-arm64"
  | "bun-windows-x64";

const allTargets: { target: BunCrossTarget; outfile: string }[] = [
  { target: "bun-linux-x64",    outfile: "./binaries/anpan-os-linux-x64"    },
  { target: "bun-linux-arm64",  outfile: "./binaries/anpan-os-linux-arm64"  },
  { target: "bun-darwin-arm64", outfile: "./binaries/anpan-os-darwin-arm64" },
  { target: "bun-darwin-x64",   outfile: "./binaries/anpan-os-darwin-x64"   },
];

// Optional filter: BUILD_TARGETS="bun-linux-x64" (comma-separated) builds a subset.
// Used by install-local.sh to build only the host architecture, and by the release
// workflow, which builds each target on its own runner.
const filter = Bun.env.BUILD_TARGETS?.split(",").map((t) => t.trim()).filter(Boolean);
const targets = filter?.length
  ? allTargets.filter((t) => filter.includes(t.target))
  : allTargets;

if (targets.length === 0) {
  console.error(`❌ BUILD_TARGETS matched no known target. Known: ${allTargets.map((t) => t.target).join(", ")}`);
  process.exit(1);
}

/**
 * The target this machine can compile ahead of time. Bun's AOT compiler turns the code into
 * machine code for the platform it runs on and cannot cross-compile, so only this one target
 * gets it; the others are bundled with the runtime as before.
 */
const HOST_TARGET = `bun-${process.platform}-${process.arch}` as BunCrossTarget;

// BUILD_AOT=0 bundles every target the old way, for comparison or if AOT misbehaves.
const aotEnabled = Bun.env.BUILD_AOT !== "0";
// The release workflow sets BUILD_REQUIRE_AOT=1: a release binary built without AOT, because
// it landed on the wrong runner, is a mistake to stop at rather than ship.
const aotRequired = Bun.env.BUILD_REQUIRE_AOT === "1";

const define = {
  "process.env.NODE_ENV":    JSON.stringify("production"),
  "process.env.RUN_MODE":    JSON.stringify("binary"),
  "process.env.APP_VERSION": JSON.stringify(APP_VERSION),
};

/**
 * Hands `import x from "./file" with { type: "text" }` to the bundler as a JavaScript string.
 *
 * Works around a Bun 1.5.0 bug: with any build plugin present (tailwind's, here), the
 * attribute is seen when the import is resolved but lost when the file is loaded, which
 * reports the `js` loader instead of `text`. The bundler then treats the file as an asset,
 * and under AOT the import becomes its path inside the executable (`/$bunfs/root/…sql`).
 * The migrations, the logo and the terminal's shell hooks are imported this way, and the
 * first symptom was a binary whose database migration ran a file path as SQL.
 *
 * Taking these imports at resolve time, into a namespace of their own, sidesteps the lost
 * attribute. Imports without it, such as the frontend's logo as a file URL, are untouched.
 */
const textImports: BunPlugin = {
  name: "text-imports",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.with?.type !== "text") return undefined;
      return { path: resolve(dirname(args.importer), args.path), namespace: "anpan-text" };
    });
    build.onLoad({ filter: /.*/, namespace: "anpan-text" }, async (args) => ({
      contents: `export default ${JSON.stringify(await Bun.file(args.path).text())};`,
      loader: "js",
    }));
  },
};

// Refused before anything is deleted, so a mistaken run leaves the binaries it had.
if (aotRequired) {
  const cannot = targets.filter(({ target }) => !aotEnabled || target !== HOST_TARGET);
  for (const { target } of cannot) {
    console.error(`   ❌ ${target}: BUILD_REQUIRE_AOT=1, but this machine can only compile ${HOST_TARGET} ahead of time${aotEnabled ? "" : " (and BUILD_AOT=0)"}`);
  }
  if (cannot.length > 0) process.exit(1);
}

// Remove only the artifacts we are about to rebuild, so a filtered build
// does not delete a previously built binary for another architecture.
for (const { outfile } of targets) await Bun.$`rm -f ${outfile}`;

let allPassed = true;

for (const { target, outfile } of targets) {
  const aot = aotEnabled && target === HOST_TARGET;
  process.stdout.write(`   Building ${target} (${aot ? "AOT" : "bundled, trimmed"})...`);

  const result = await Bun.build({
    entrypoints: ["./src/index.ts"],
    compile: {
      outfile,
      // An installed binary takes its settings from how it was installed, not from the folder
      // it happens to be run in. By default Bun reads .env and bunfig.toml from the current
      // directory even in a compiled executable: run from this repo, whose .env sets
      // RUNTIME_CONFIG_DIR=./configs, the installed binary pointed itself at whatever that
      // folder held. bunfig.toml can name preload scripts, so a stray one in the working
      // directory would run inside a binary started with sudo. `bun run` still reads both.
      autoloadDotenv: false,
      autoloadBunfig: false,
      // AOT: machine code for this platform. Measured against the bundled build it starts
      // in 27 ms instead of ~120, idles at ~61 MB instead of ~74 and uses a fifth of the idle
      // CPU, at a few percent of peak throughput. Not trimmed: on AOT, trim found only 3.5 MB
      // to remove here, too little to risk an unused-looking API being missing at run time.
      // Bundled: trim only removes Bun's own command-line tools, which anpan-os never runs,
      // and takes the binary from 169 MB to 97.
      ...(aot ? { aot: true } : { trim: true }),
    },
    plugins: [textImports, twPlugin],
    minify: true,
    // AOT takes the host's own platform; naming a cross target would ask it to cross-compile.
    target: aot ? "bun" : (target as "bun"),
    define,
  });

  if (!result.success) {
    console.log(" ❌");
    for (const log of result.logs) console.error(`      ${log.message}`);
    allPassed = false;
  } else {
    const size = Bun.file(outfile).size;
    console.log(` ✅  (${(size / 1024 / 1024).toFixed(1)} MB)`);
  }
}

if (!allPassed) {
  console.error("\n❌ One or more binary builds failed.");
  process.exit(1);
}

console.log("\n🎉 Build successful!");
console.log("   📂 Binaries: ./binaries/");
for (const { outfile } of targets) {
  console.log(`      ${outfile}`);
}
console.log("\n💡 Deploy: copy binary to target machine and run it — no other files needed.");
