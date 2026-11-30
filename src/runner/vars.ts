/**
 * 变量插值：执行资产里用 `${name}` 引用前序步骤、账号、环境与人工输入。
 *
 * 只实现最小语法：整值替换保留类型，字符串内替换转字符串。未定义的变量直接报错，
 * 避免把空字符串当成有效测试数据继续执行。
 */
export class MissingVariableError extends Error {
  constructor(readonly name: string) {
    super(`未定义的执行变量：${name}`);
  }
}

const WHOLE = /^\$\{([a-zA-Z0-9_.-]+)\}$/;
const INLINE = /\$\{([a-zA-Z0-9_.-]+)\}/g;

function walk(value: unknown, parts: string[]): { found: boolean; value?: unknown } {
  let cursor: unknown = value;
  for (const part of parts) {
    if (cursor === null || typeof cursor !== "object" || !Object.hasOwn(cursor as object, part)) {
      return { found: false };
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return { found: true, value: cursor };
}

function lookup(vars: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(vars, name)) return vars[name];
  // saveAs 允许点号形式（如 data.login），模型又常写 data.login.token：
  // 依次用「最长已登记点号前缀」取值，再在结果上继续按剩余路径走。
  const segments = name.split(".");
  for (let prefixLength = segments.length - 1; prefixLength >= 1; prefixLength--) {
    const prefix = segments.slice(0, prefixLength).join(".");
    if (!Object.hasOwn(vars, prefix)) continue;
    const walked = walk(vars[prefix], segments.slice(prefixLength));
    if (walked.found) return walked.value;
  }
  const nested = walk(vars, segments);
  if (nested.found) return nested.value;
  throw new MissingVariableError(name);
}

/**
 * 认证类字段的兼容取值：登录接口通常返回整体对象（{code, token}），模型又常直接写
 * `${login}`。只在字段名属于认证惯用时取标量，避免把任意对象悄悄压成字符串。
 */
const AUTH_SCALAR_KEYS = ["token", "access_token", "accessToken", "jwt", "id_token"];

function scalarForTemplate(value: unknown, name: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object") {
    for (const key of AUTH_SCALAR_KEYS) {
      const candidate = (value as Record<string, unknown>)[key];
      if (typeof candidate === "string" && candidate) return candidate;
    }
    throw new MissingVariableError(`${name}（该变量是对象，请用 extract 取具体字段）`);
  }
  throw new MissingVariableError(name);
}

export function interpolateValue(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    const whole = value.match(WHOLE);
    if (whole) return lookup(vars, whole[1]!);
    return value.replace(INLINE, (_match, name: string) => scalarForTemplate(lookup(vars, name), name));
  }
  if (Array.isArray(value)) return value.map((item) => interpolateValue(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, interpolateValue(item, vars)]),
    );
  }
  return value;
}

/**
 * JSON path 子集：`a.b[0].c`、`$.a.b`，以及按字段筛选 `a[stock=0].sku`。
 *
 * 为什么需要筛选：选测试数据不能靠数组下标猜（"第一个商品"可能是库存充足的那个）。
 * 筛选语义是「第一个满足 field=value 的元素」，找不到即 not found，绝不回落成下标 0。
 */
export function readJsonPath(value: unknown, path: string): { found: boolean; value?: unknown } {
  const normalized = path.replace(/^\$\.?/, "");
  if (!normalized) return { found: true, value };
  let cursor: unknown = value;
  for (const rawPart of normalized.split(".")) {
    if (cursor === null || cursor === undefined) return { found: false };
    let part = rawPart;
    const selectors: Array<
      | { kind: "index"; index: number }
      | { kind: "filter"; conditions: Array<{ field: string; operator: string; expected: string }> }
    > = [];
    const bracketMatch = part.match(/^(.*?)((?:\[[^\]]+])+)$/);
    if (bracketMatch) {
      part = bracketMatch[1] ?? "";
      for (const match of bracketMatch[2]!.matchAll(/\[([^\]]+)]/g)) {
        const token = (match[1] ?? "").trim();
        if (/^\d+$/.test(token)) {
          selectors.push({ kind: "index", index: Number(token) });
          continue;
        }
        // 支持 =、==、!=、>、>=、<、<=，以及用 && / and 连接的多条件：模型常用
        // data[stock>0 && stock<3] 表达「低库存商品」。
        const clauses = token.split(/\s*(?:&&|\band\b)\s*/i).map((clause) => clause.trim()).filter(Boolean);
        if (!clauses.length) return { found: false };
        const conditions: Array<{ field: string; operator: string; expected: string }> = [];
        for (const clause of clauses) {
          const filter = clause.match(/^[\w.]+\s*(===|==|=|!==|!=|>=|<=|>|<)\s*.+$/);
          if (!filter) return { found: false };
          const operator = filter[1]!;
          const field = clause.slice(0, clause.indexOf(operator)).trim();
          const expected = clause.slice(clause.indexOf(operator) + operator.length).trim();
          conditions.push({ field, operator, expected });
        }
        selectors.push({ kind: "filter", conditions });
      }
    }
    if (part) {
      if (typeof cursor !== "object" || !Object.hasOwn(cursor as object, part)) return { found: false };
      cursor = (cursor as Record<string, unknown>)[part];
    }
    for (const selector of selectors) {
      if (!Array.isArray(cursor)) return { found: false };
      if (selector.kind === "index") {
        if (cursor.length <= selector.index) return { found: false };
        cursor = cursor[selector.index];
        continue;
      }
      const hit = cursor.find((item) => {
        if (item === null || typeof item !== "object") return false;
        // 多条件之间是「且」：任一条件不满足就跳过该元素。
        return selector.conditions.every((condition) => {
          const actual = (item as Record<string, unknown>)[condition.field];
          const wanted = condition.expected.replace(/^["']|["']$/g, "");
          const numeric = Number(actual);
          const target = Number(wanted);
          const bothNumeric = Number.isFinite(numeric) && Number.isFinite(target) && wanted !== "";
          switch (condition.operator) {
            case "!=":
            case "!==":
              return String(actual) !== wanted;
            case ">":
              return bothNumeric && numeric > target;
            case ">=":
              return bothNumeric && numeric >= target;
            case "<":
              return bothNumeric && numeric < target;
            case "<=":
              return bothNumeric && numeric <= target;
            default:
              return String(actual) === wanted;
          }
        });
      });
      if (hit === undefined) return { found: false };
      cursor = hit;
    }
  }
  return { found: true, value: cursor };
}

/** 断言比较：数字/布尔按值比较，其余按 JSON 结构比较，避免 "200" 与 200 的假失败。 */
export function sameValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === "number" || typeof expected === "number") {
    return Number(actual) === Number(expected);
  }
  try {
    return JSON.stringify(actual) === JSON.stringify(expected);
  } catch {
    return actual === expected;
  }
}
