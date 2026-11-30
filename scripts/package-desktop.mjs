// The output directory must be new so a failed package can never replace an installed release.
import { cp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const [destination] = process.argv.slice(2);
if (!destination) throw new Error("请指定新的运行包输出目录");
const out = resolve(destination);
const meta = JSON.parse(await readFile(join(root, "dist/desktop-inputs.json"), "utf8"));
if (Object.keys(meta.inputs).some(path => /(?:^|\/)(?:packages\/(?:server|provider|services|client|shared)|apps\/zcode-cli|@zcode)\//.test(path) || /^\.\.\/(?:server|provider|services|client|shared)\//.test(path))) {
  throw new Error("运行包包含其他工程的执行模块");
}
await mkdir(out);
async function copy(relative, source = join(root, relative)) {
  const target = join(out, relative);
  await mkdir(dirname(target), {recursive: true});
  await cp(source, target, {recursive: true, verbatimSymlinks: true});
}
try {
  for (const asset of ["public", "dist/entry-bundle.mjs", "src/attachment-reader.py", "src/attachment-vision.jxa",
    "src/attachment_pdf.py", "scripts/qa-repair-target.cjs"]) await copy(asset);
  for (const name of ["marked", "playwright-core"]) {
    const pkg = dirname(require.resolve(name + "/package.json"));
    await copy("node_modules/" + name, await realpath(pkg));
  }
  // OCR is optional on new installations. Keep a configured installation usable offline.
  const ocr = await realpath(join(root, ".runtime/rapidocr")).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (ocr) await copy(".runtime/rapidocr", ocr);
  console.log("已生成桌面运行包", out);
} catch (error) {
  await rm(out, {recursive: true, force: true});
  throw error;
}
