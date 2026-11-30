import { createServer } from "node:http";
import { provinceRanking } from "./src/ranking.mjs";

const { LOCAL_AGENT_QA_USERNAME: username, LOCAL_AGENT_QA_PASSWORD: password } = process.env;
if (!username || !password) throw Error("本地榜单样例需要本次测试的账号和口令。");
const authorization = "Basic " + Buffer.from(username + ":" + password).toString("base64");
const data = [5, 11, 3, 7, 9, 10, 1, 4, 6, 8, 2].map((count) => ({
  name: "企业-" + String(count).padStart(2, "0"),
  province: "省-A",
  count,
}));
const otherProvince = { name: "外省企业", province: "省-B", count: 90 };
const pages = new Map([
  ["/rankings", [...data, otherProvince]],
  ["/single", [data[0], otherProvince]],
]);

const server = createServer((request, response) => {
  const sample = pages.get(request.url);
  if (request.method !== "GET" || !sample) {
    response.writeHead(404).end();
    return;
  }
  if (request.headers.authorization !== authorization) {
    response.writeHead(401, { "www-authenticate": 'Basic realm="Local QA fixture"' }).end();
    return;
  }
  const rows = provinceRanking(sample, "省-A")
    .map(
      ({ name, province, count }) =>
        `<tr><td>${name}</td><td>${province}</td><td>${count}</td></tr>`,
    )
    .join("");
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>本省榜单</title>
    <style>body{font:16px system-ui,sans-serif;padding:24px;color:#183741}table{width:600px;border-collapse:collapse}
    th,td,caption{padding:8px 16px;text-align:left}caption{background:#184651;color:white;font-size:20px}
    th{background:#ecf2f1}td{border-bottom:1px solid #d6e1df}</style></head><body>
    <table><caption>不合规签名总数 TOP10</caption><thead><tr><th>企业</th><th>省份</th><th>不合规量</th></tr></thead>
    <tbody>${rows}</tbody></table></body></html>`);
});
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: server.address().port })));
