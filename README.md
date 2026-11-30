# LocalAgentDesk

LocalAgentDesk 是一个本地运行的 AI 对话与 QA 测试工作台，使用 LangGraph.js 编排模型调用、工具和审批。支持管理测试用例、执行 API/UI 检查、保留测试证据和查看报告。需要模型时，请配置自己的兼容服务，不要把密钥、真实需求、业务地址或用户数据提交到仓库。

## 从源码启动

需要 Node.js 22.18 或更新版本以及 pnpm 10。安装依赖后即可启动本机 Web 界面：

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm start
```

默认本地地址：`http://127.0.0.1:4317`。默认数据目录是 `~/.localagent`；可用 `LOCAL_AGENT_DATA_DIR` 指定隔离的测试目录。部分浏览器、附件和审核功能需要额外配置；源代码发布不包含 macOS 应用安装包、浏览器二进制、模型或 OCR 权重。

`pnpm typecheck` 检查类型；`pnpm test:all` 运行仓库的本地回归，浏览器用例需要可用的 Chromium。先在合成数据或授权测试环境中使用，不要将本机端口暴露到公网。文件、命令和浏览器操作可能改变数据，请核对目标和审批内容。

## 许可证与署名

许可与上游归属见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)；随附资源的声明见 [第三方声明](public/THIRD_PARTY_NOTICES.txt)。
