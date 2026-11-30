import { parse, type AnyNode, type Node, type CallExpression } from "acorn";
import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

function numericOperands(call: CallExpression): [Node, Node] | undefined {
  const method = call.callee;
  if (
    method.type !== "MemberExpression" ||
    method.computed ||
    method.property.type !== "Identifier" ||
    !["sort", "toSorted"].includes(method.property.name) ||
    call.arguments.length !== 1
  )
    return;
  const compare = call.arguments[0];
  if (compare?.type !== "ArrowFunctionExpression" || compare.async || compare.params.length !== 2)
    return;
  const [a, b] = compare.params;
  if (a?.type !== "Identifier" || b?.type !== "Identifier" || a.name === b.name) return;
  const body = compare.body;
  const expression =
    body.type === "BlockStatement"
      ? body.body.length === 1 && body.body[0]?.type === "ReturnStatement"
        ? body.body[0].argument
        : null
      : body;
  if (expression?.type !== "BinaryExpression" || expression.operator !== "-") return;
  let { left, right } = expression;
  if (left.type === "MemberExpression" && right.type === "MemberExpression") {
    if (
      left.computed ||
      right.computed ||
      left.optional ||
      right.optional ||
      left.property.type !== "Identifier" ||
      right.property.type !== "Identifier" ||
      left.property.name !== right.property.name
    )
      return;
    if (left.object.type !== "Identifier" || right.object.type !== "Identifier") return;
    left = left.object;
    right = right.object;
  }
  if (
    left.type !== "Identifier" ||
    right.type !== "Identifier" ||
    left.name === right.name ||
    ![a.name, b.name].includes(left.name) ||
    ![a.name, b.name].includes(right.name)
  )
    return;
  return [left, right];
}

function* calls(root: AnyNode): Generator<CallExpression> {
  const pending = [root];
  while (pending.length) {
    const current = pending.pop()!;
    if (current.type === "CallExpression") yield current;
    for (const value of Object.values(current)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === "object" && typeof child.type === "string")
          pending.push(child as AnyNode);
      }
    }
  }
}

export async function generateSortRepair(worktree: string, productFiles: string[]) {
  // 只交换减法两端的形参引用，避免改动注释、字符串、用例或排序前后的数据处理。
  const root = await realpath(worktree);
  let candidate: { file: string; before: Buffer; after: Buffer } | undefined;
  const ambiguous = () => new Error("无法在授权产品文件中确定唯一的数值排序比较器。");
  for (const file of productFiles) {
    if (![".js", ".mjs", ".cjs"].includes(extname(file))) continue;
    const fullPath = resolve(root, file);
    const scoped = relative(root, fullPath);
    if (
      scoped !== file ||
      isAbsolute(file) ||
      scoped === ".." ||
      scoped.startsWith(".." + sep) ||
      (await realpath(fullPath)) !== fullPath
    )
      throw new Error("排序修复只读取当前工作树内的授权文件。");
    const stat = await lstat(fullPath);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error("授权脚本超出本地排序修复范围。");
    const before = await readFile(fullPath);
    const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before);
    const tree = parse(source, {
      ecmaVersion: "latest",
      sourceType: file.endsWith(".cjs") ? "script" : "module",
    });
    for (const call of calls(tree)) {
      const pair = numericOperands(call);
      if (!pair) continue;
      if (candidate) throw ambiguous();
      const [left, right] = pair;
      const after =
        source.slice(0, left.start) +
        source.slice(right.start, right.end) +
        source.slice(left.end, right.start) +
        source.slice(left.start, left.end) +
        source.slice(right.end);
      candidate = { file, before, after: Buffer.from(after) };
    }
  }
  if (!candidate) throw ambiguous();
  return candidate;
}
