/**
 * 受控凭据存储：`secrets.json`（0600）只保存账号密码与模型 Key，按 environment / account 索引。
 *
 * 为什么单独存：SQLite 会被报告、导出与调试读取；把密钥留在库或接口里会随报告扩散。
 * 本实现是本地文件权限保护，不声称 OS 钥匙串加密，界面上如实标注。
 */
import { readFile, rename, writeFile } from "node:fs/promises";

interface SecretsFile {
  version: 1;
  modelApiKey: string | null;
  accounts: Record<string, { password: string }>;
}

const EMPTY: SecretsFile = { version: 1, modelApiKey: null, accounts: {} };

export class Secrets {
  private constructor(
    readonly path: string,
    private data: SecretsFile,
  ) {}

  static async load(path: string): Promise<Secrets> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as SecretsFile;
      if (parsed.version !== 1) throw new Error("凭据文件版本不受支持");
      return new Secrets(path, {
        version: 1,
        modelApiKey: typeof parsed.modelApiKey === "string" ? parsed.modelApiKey : null,
        accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeFile(path, JSON.stringify(EMPTY, null, 2), { mode: 0o600 });
      return new Secrets(path, structuredClone(EMPTY));
    }
  }

  private async persist(): Promise<void> {
    const temporary = `${this.path}.tmp`;
    await writeFile(temporary, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    await rename(temporary, this.path);
  }

  modelKey(): string | null {
    return this.data.modelApiKey;
  }

  async setModelKey(key: string | null): Promise<void> {
    this.data.modelApiKey = key && key.trim() ? key.trim() : null;
    await this.persist();
  }

  accountPassword(accountId: string): string {
    return this.data.accounts[accountId]?.password ?? "";
  }

  async setAccountPassword(accountId: string, password: string): Promise<void> {
    if (!password) delete this.data.accounts[accountId];
    else this.data.accounts[accountId] = { password };
    await this.persist();
  }

  hasAccountPassword(accountId: string): boolean {
    return Boolean(this.data.accounts[accountId]?.password);
  }
}
