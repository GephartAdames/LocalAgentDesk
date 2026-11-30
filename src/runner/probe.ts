/**
 * 目标页面探针：在执行前读取入口页面的真实控件，供计划生成参考。
 *
 * 为什么需要：模型凭空猜 testid 会产出不可执行的定位器。这里只做「只读、无副作用」的
 * 入口页抓取（不登录、不点击、不写入），提取 label / button 文案 / testid / 表单字段，
 * 让计划优先使用页面上真实存在的稳定定位。
 */
const KEEP_TAGS = /<(label|button|input|select|textarea|option|h1|h2|h3|form)\b[^>]*>/gi;

function attributesOf(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.matchAll(/([a-zA-Z-]+)\s*=\s*"([^"]*)"/g)) {
    result[match[1]!.toLowerCase()] = match[2]!;
  }
  return result;
}

/** 把 HTML 压成控件清单；不保留脚本、样式与业务数据。 */
export function summarizePageControls(html: string, budget = 3500): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const lines: string[] = [];
  const labelText = new Map<string, string>();
  for (const match of withoutScripts.matchAll(/<label[^>]*for\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/label>/gi)) {
    labelText.set(match[1]!, match[2]!.replace(/<[^>]+>/g, "").trim());
  }
  for (const match of withoutScripts.matchAll(KEEP_TAGS)) {
    const tag = match[0];
    const name = match[1]!.toLowerCase();
    const attributes = attributesOf(tag);
    if (name === "option") {
      if (attributes.value) lines.push(`  option value="${attributes.value}"`);
      continue;
    }
    const parts: string[] = [name];
    if (attributes["data-testid"]) parts.push(`testid="${attributes["data-testid"]}"`);
    if (attributes.id) parts.push(`id="${attributes.id}"`);
    if (attributes.name) parts.push(`name="${attributes.name}"`);
    if (attributes.type) parts.push(`type="${attributes.type}"`);
    if (attributes.placeholder) parts.push(`placeholder="${attributes.placeholder}"`);
    if (attributes["aria-label"]) parts.push(`aria-label="${attributes["aria-label"]}"`);
    if (name === "label" && attributes.for && labelText.has(attributes.for)) {
      parts.push(`text="${labelText.get(attributes.for)}"`);
    }
    if (name === "button" || /^h[123]$/.test(name)) {
      const text = withoutScripts
        .slice(match.index ?? 0)
        .match(/<button[^>]*>([\s\S]*?)<\/button>/i)?.[1]
        ?.replace(/<[^>]+>/g, "")
        .trim();
      if (text) parts.push(`text="${text.slice(0, 40)}"`);
    }
    lines.push(`- ${parts.join(" ")}`);
    if (lines.join("\n").length > budget) {
      lines.push("- …（控件清单被截断）");
      break;
    }
  }
  return lines.join("\n");
}

export async function probeEntryPage(baseUrl: string, path = "/"): Promise<string> {
  try {
    const response = await fetch(new URL(path, baseUrl).href, {
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
      headers: { "user-agent": "local-test-agent/probe" },
    });
    if (!response.ok) return `入口页面返回 HTTP ${response.status}`;
    const html = await response.text();
    return summarizePageControls(html);
  } catch (error) {
    return `入口页面不可访问：${error instanceof Error ? error.message : "未知错误"}`;
  }
}
