import { randomUUID } from "node:crypto";
import { newGraphTurn, runLocalGraphTurn } from "./localGraphEngine.js";
import { createLocalGraphModel, type GraphBinding } from "./localGraphModel.js";
import type { QaAgent } from "./qaLoopTypes.js";
import { qaDocumentFigurePrompt, type CaptureDocumentVision } from "./qaLoopDocument.js";
import { maxQaReplyLength, qaTurnDeadline } from "./qaTurnDeadline.js";

type ResolveBinding = () => Promise<GraphBinding>;

export function createQaGraphExecutor(resolveBinding: ResolveBinding): QaAgent {
  return async ({ prompt, workspace, signal, onText, onActivity, onIdentity }) => {
    signal.throwIfAborted();
    const binding = await resolveBinding();
    const turnId = randomUUID();
    const deadline = qaTurnDeadline("LocalAgent", signal);
    try {
      deadline.signal.throwIfAborted();
      onActivity?.("session_ready");
      onActivity?.("turn_accepted");
      onIdentity?.({ threadId: randomUUID(), turnId, model: binding.provider.model });
      deadline.accepted();
      let length = 0;
      const turn = await runLocalGraphTurn(newGraphTurn(turnId, [{ role: "user", text: prompt }]), {
        model: createLocalGraphModel(binding.provider, binding.apiKey, (retry) =>
          onActivity?.("retrying", retry),
        ),
        workspace,
        contextWindow: binding.provider.contextWindow,
        signal: deadline.signal,
        toolsEnabled: false,
        onText: (_, delta) => {
          length += delta.length;
          if (length > maxQaReplyLength) throw Error("模型公开输出超过本轮上限。");
          deadline.receivedText();
          onText(delta);
        },
      });
      const result = turn.messages.at(-1);
      if (turn.phase !== "done" || result?.role !== "assistant" || !result.text.trim())
        throw Error("任务未取得有效模型结果。");
      return result.text;
    } finally {
      deadline.close();
    }
  };
}

export function createDocumentVision(
  resolveBinding: ResolveBinding,
  supportsImage: () => boolean | undefined,
): CaptureDocumentVision {
  return async () => {
    const selected = supportsImage();
    if (selected === false) return;
    if (selected === undefined) throw Error("尚未确认当前模型的图片输入能力。");
    const binding = await resolveBinding();
    if (!binding.provider.supportsImage) throw Error("当前模型的图片输入配置已变化。");
    const infer = createLocalGraphModel(binding.provider, binding.apiKey);
    return async (figure, caller) => {
      const timeout = AbortSignal.timeout(180000);
      const signal = caller ? AbortSignal.any([timeout, caller]) : timeout;
      const result = await infer({
        tools: [],
        signal,
        onText: () => {},
        messages: [
          {
            role: "user",
            text: qaDocumentFigurePrompt(figure),
            images: [{ id: figure.label, mimeType: figure.mimeType, base64: figure.base64 }],
          },
        ],
      });
      if (result.calls.length) throw Error("图片识读仅接受模型文本。");
      return result.text;
    };
  };
}
