import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSortRepair } from "../src/qaSortRepair.js";

const root = await mkdtemp(join(tmpdir(), "localagent-sort-"));
try {
  const source =
    "// .sort((x, y) => x - y)\nexport const rank = rows => rows.sort((left, right) => left.score /* 计数 */ - right.score);\n";
  await writeFile(join(root, "rank.mjs"), source);
  const candidate = await generateSortRepair(root, ["rank.mjs"]);
  assert.equal(candidate.before.toString(), source);
  assert.equal(
    candidate.after.toString(),
    source.replace("left.score /* 计数 */ - right.score", "right.score /* 计数 */ - left.score"),
  );
  assert.equal(await readFile(join(root, "rank.mjs"), "utf8"), source);
  await writeFile(join(root, "also.mjs"), "export const sorted = xs => xs.sort((a,b)=>a-b)");
  await assert.rejects(generateSortRepair(root, ["rank.mjs", "also.mjs"]), /唯一/);
  await writeFile(
    join(root, "also.mjs"),
    "// sort((a,b)=>a-b)\nexport const data = 'rows.sort((a,b)=>a-b)'",
  );
  await assert.rejects(generateSortRepair(root, ["also.mjs"]), /唯一/);
  console.log("PASS JavaScript 排序候选由真实语法与唯一位置确定，原文件与注释保持完整");
} finally {
  await rm(root, { recursive: true, force: true });
}
