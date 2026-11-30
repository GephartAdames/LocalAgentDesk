import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newGraphTurn, runLocalGraphTurn } from "../src/localGraphEngine.js";
import type { GraphRunOptions } from "../src/localGraphTypes.js";
const workspace = await mkdtemp(join(tmpdir(), "graph-small-"));
try {
  await writeFile(join(workspace, "record.txt"), "stock-12");
  for (const contextWindow of [1024, 3000]) {
    const seen: string[][] = [];
    const opts: GraphRunOptions = {
      workspace,
      signal: new AbortController().signal,
      contextWindow,
      model: async ({ tools, messages }) => {
        seen.push(tools.map((t) => t.name));
        const last = messages.at(-1)!;
        if (last.callId === "read") return { text: last.text, calls: [] };
        if (last.callId === "search") {
          assert(tools.find((t) => t.name === "Read")?.parameters.properties);
          return {
            text: "",
            calls: [{ id: "read", name: "Read", args: { file_path: "record.txt" } }],
          };
        }
        assert.deepEqual(
          tools.map((t) => t.name),
          ["ToolSearch"],
        );
        return { text: "", calls: [{ id: "search", name: "ToolSearch", args: { name: "Read" } }] };
      },
    };
    const turn = newGraphTurn("small", [
      { role: "system", text: "Read the requested workspace file." },
      { role: "user", text: "查看 record.txt" },
    ]);
    const out = await runLocalGraphTurn(turn, opts);
    assert.equal(out.messages.at(-1)!.text, "stock-12");
    assert.equal(seen.length, 3);
    const denied = await runLocalGraphTurn(
      { ...turn, planning: true },
      {
        ...opts,
        model: async ({ messages }) =>
          messages.at(-1)?.role === "tool"
            ? { text: messages.at(-1)!.text, calls: [] }
            : {
                text: "",
                calls: [{ id: "select-write", name: "ToolSearch", args: { name: "Write" } }],
              },
      },
    );
    assert.match(denied.messages.at(-1)!.text, /未开放|不可用/);
  }
  assert.equal(await readFile(join(workspace, "record.txt"), "utf8"), "stock-12");
  console.log("PASS 1024/3000 小窗口普通聊天发现工具、载入真实参数并读回文件，规划权限过滤");
} finally {
  await rm(workspace, { recursive: true, force: true });
}
