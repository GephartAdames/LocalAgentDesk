import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newGraphTurn, runLocalGraphTurn } from "../src/localGraphEngine.js";
import type { GraphRunOptions, GraphToolCall } from "../src/localGraphTypes.js";

const temp = await mkdtemp(join(tmpdir(), "localagent-skill-"));
const workspace = join(temp, "project"),
  root = join(workspace, ".agents", "skills");
const controller = new AbortController();
const make = async (folder: string, content: string) => {
  await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, folder, "SKILL.md"), content);
};
const tool = (name: string, args: Record<string, unknown> = {}): GraphToolCall => ({
  id: "tool",
  name,
  args,
});
async function execute(call: GraphToolCall, signal = controller.signal, dir = workspace) {
  const opts: GraphRunOptions = {
    workspace: dir,
    signal,
    model: async ({ messages, tools }) => {
      assert(
        tools.some((t) => t.name === "Skill"),
        "Skill must be advertised to the model",
      );
      return messages.at(-1)?.role === "tool"
        ? { text: "done", calls: [] }
        : { text: "", calls: [call] };
    },
  };
  const turn = await runLocalGraphTurn(
    newGraphTurn("test", [{ role: "user", text: "test local skill" }]),
    opts,
  );
  const observation = turn.messages.find((m) => m.role === "tool");
  assert(observation);
  return observation.text;
}
try {
  const manifest = "---\nname: pipeline-check\ndescription: >\n  Collect fixture\n  totals.\n---\n";
  const skillPath = join(root, "checks", "SKILL.md");
  await make(
    "checks",
    manifest +
      "Inspect count from ${ZCODE_SKILL_DIR}/counts.txt.\nNever execute a script automatically.",
  );
  await make("handwritten", "Plain handwritten instructions.");
  await make("broken", "---\nname: invalid\n---\nBODY_NOT_DISCLOSED");
  await mkdir(join(root, "external-link"), { recursive: true });
  await writeFile(join(temp, "private.md"), "PRIVATE_MARKER");
  await symlink(join(temp, "private.md"), join(root, "external-link", "SKILL.md"));
  const catalog = JSON.parse(await execute(tool("Skill")));
  assert.deepEqual(
    catalog.skills.map((s: { name: string }) => s.name),
    ["handwritten", "pipeline-check"],
  );
  const summary = catalog.skills[1];
  assert.equal(summary.description, "Collect fixture totals.");
  assert(summary.revision);
  assert(!JSON.stringify(catalog).includes("Never execute"));
  assert(!JSON.stringify(catalog).includes("PRIVATE_MARKER"));
  assert(catalog.unavailable.includes("broken"));
  const invocation = JSON.parse(
    await execute(
      tool("Skill", { skill: summary.name, args: "synthetic sample", revision: summary.revision }),
    ),
  );
  assert.equal(invocation.name, "pipeline-check");
  assert.equal(invocation.args, "synthetic sample");
  assert(invocation.content.includes(invocation.baseDirectory + "/counts.txt"));
  assert(!invocation.content.includes("description:"));
  assert.equal(
    JSON.parse(await execute(tool("Skill", { name: "handwritten" }))).content,
    "Plain handwritten instructions.",
  );
  assert.match(await execute(tool("Skill", { skill: "one", name: "two" })), /名称/);
  assert.match(await execute(tool("Skill", { revision: summary.revision })), /名称/);
  const other = join(temp, "other");
  const otherFolder = join(other, ".agents", "skills", "checks");
  await mkdir(otherFolder, { recursive: true });
  await writeFile(join(otherFolder, "SKILL.md"), manifest + "OTHER_WORKSPACE");
  const [oldContents, otherContents, wrongRevision] = await Promise.all([
    execute(tool("Skill", { skill: summary.name })),
    execute(tool("Skill", { skill: summary.name }), controller.signal, other),
    execute(
      tool("Skill", { skill: summary.name, revision: summary.revision }),
      controller.signal,
      other,
    ),
  ]);
  assert(!JSON.parse(oldContents).content.includes("OTHER_WORKSPACE"));
  assert.equal(JSON.parse(otherContents).content, "OTHER_WORKSPACE");
  assert.match(wrongRevision, /变化/);
  await writeFile(skillPath, manifest + "changed");
  assert.match(
    await execute(tool("Skill", { skill: "pipeline-check", revision: summary.revision })),
    /变化/,
  );
  assert.match(await execute(tool("Skill", { skill: "../private" })), /名称/);
  assert.match(await execute(tool("Skill", { skill: "external-link" })), /未找到/);
  await make("duplicate", manifest + "other");
  assert.match(await execute(tool("Skill", { skill: "pipeline-check" })), /重复/);
  await make("large", "x".repeat(105000));
  const large = JSON.parse(await execute(tool("Skill", { skill: "large" })));
  assert(large.truncated);
  assert(Buffer.byteLength(large.content) <= 100000);
  const changed = await readFile(skillPath, "utf8");
  assert.equal(changed, manifest + "changed");
  const abort = AbortSignal.abort();
  await assert.rejects(execute(tool("Skill"), abort));
  await rm(join(workspace, ".agents"), { recursive: true, force: true });
  assert.deepEqual(JSON.parse(await execute(tool("Skill"))).skills, []);
  await symlink(temp, join(workspace, ".agents"));
  assert.match(await execute(tool("Skill")), /链接/);
  console.log(
    "PASS Skill discovery, alias, YAML, revision guard, collisions, local scopes, links, bounded file, cancellation and zero writes",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
