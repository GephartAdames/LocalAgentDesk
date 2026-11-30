import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { GraphModels } from "../src/localGraphSettings.js";
import {
  LocalSettings,
  modelsListUrl,
  parseApiBackend,
  parseProvider,
  providerApiTypeFor,
} from "../src/settings.js";

function expectThrow(fn: () => unknown, messageIncludes: string) {
  try {
    fn();
    assert.fail(`expected throw containing ${messageIncludes}`);
  } catch (error) {
    assert.match(String((error as Error).message || error), new RegExp(messageIncludes));
  }
}

const openai = parseProvider({
  preset: "custom",
  baseUrl: "http://127.0.0.1:3000/v1",
  model: "gpt-test",
  apiBackend: "chat_completions",
  contextWindow: 8192,
});
assert.equal(openai.apiBackend, "chat_completions");
assert.equal(parseProvider({ ...openai, imageInputMode: "enabled" }).imageInputMode, "enabled");
expectThrow(() => parseProvider({ ...openai, imageInputMode: "unrecognized" }), "图片输入");
assert.equal(parseProvider({ ...openai, supportsImage: true }).supportsImage, undefined);
assert.equal(providerApiTypeFor(openai.apiBackend), "openai-chat-completions");
assert.equal(modelsListUrl(openai.baseUrl, openai.apiBackend), "http://127.0.0.1:3000/v1/models");

const anthropic = parseProvider({
  preset: "custom",
  baseUrl: "https://api.anthropic.com",
  model: "claude-test",
  apiBackend: "anthropic_messages",
  contextWindow: 200000,
});
assert.equal(anthropic.apiBackend, "anthropic_messages");
assert.equal(providerApiTypeFor(anthropic.apiBackend), "anthropic-messages");
assert.equal(
  modelsListUrl(anthropic.baseUrl, anthropic.apiBackend),
  "https://api.anthropic.com/v1/models",
);
assert.equal(
  modelsListUrl("https://gateway.example/v1", "anthropic_messages"),
  "https://gateway.example/v1/models",
);

const ollama = parseProvider({
  preset: "ollama",
  baseUrl: "http://127.0.0.1:11434/v1",
  model: "llama",
  apiBackend: "anthropic_messages",
  contextWindow: 32768,
});
assert.equal(ollama.apiBackend, "chat_completions");
assert.equal(ollama.preset, "custom");
assert.equal(parseApiBackend("anthropic_messages", "lm-studio"), "chat_completions");
assert.equal(parseApiBackend(undefined, "custom"), "chat_completions");

expectThrow(
  () =>
    parseProvider({
      preset: "custom",
      baseUrl: "http://127.0.0.1:3000/v1",
      model: "x",
      apiBackend: "openai_responses",
      contextWindow: 4096,
    }),
  "API 协议",
);

const isolated = await mkdtemp(join(tmpdir(), "chat-supervision-settings-"));
const db = new DatabaseSync(":memory:");
try {
  const settings = await LocalSettings.load(isolated);
  const models = new GraphModels(settings, db);
  await models.initialize(isolated);
  assert.equal(settings.data.settings.codexSupervisionEnabled, false);
  await models.configure({ modelProvider: { ...openai, model: "gpt-4o" } });
  assert.equal(models.resolve().provider.supportsImage, false);
  await models.configure({
    modelProvider: { ...openai, model: "gpt-4o", imageInputMode: "enabled" },
  });
  assert.equal(models.resolve().provider.supportsImage, true);
  await models.configure({ codexSupervisionEnabled: true });
  assert.equal((await LocalSettings.load(isolated)).data.settings.codexSupervisionEnabled, true);
  await assert.rejects(models.configure({ codexSupervisionEnabled: "false" }), /布尔/);
  const oldFile = join(isolated, "saved.json");
  await rename(settings.path, oldFile);
  await mkdir(settings.path);
  await assert.rejects(models.configure({ codexSupervisionEnabled: false }));
  assert.equal(
    settings.data.settings.codexSupervisionEnabled,
    true,
    "未落盘的偏好不能影响下一次审核",
  );
  await rm(settings.path, { recursive: true });
  const legacy = JSON.parse(await readFile(oldFile, "utf8"));
  delete legacy.settings.codexSupervisionEnabled;
  await writeFile(settings.path, JSON.stringify(legacy));
  assert.equal((await LocalSettings.load(isolated)).data.settings.codexSupervisionEnabled, false);
} finally {
  db.close();
  await rm(isolated, { recursive: true, force: true });
}

console.log(
  JSON.stringify({
    ok: true,
    mapped: {
      chat_completions: providerApiTypeFor("chat_completions"),
      anthropic_messages: providerApiTypeFor("anthropic_messages"),
    },
  }),
);
