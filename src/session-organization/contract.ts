export interface SessionOrganization {
  beginDraft(cwd: string): Promise<void>;
  renameSession(
    sessionId: string,
    cwd: string,
    expectedTitle: string,
    title: string,
  ): Promise<void>;
  setArchived(
    sessionId: string,
    cwd: string,
    archived: boolean,
    expectedRevision: number,
  ): Promise<void>;
  useDefaultModel(
    sessionId: string,
    cwd: string,
    expectedProviderId: string,
    providerId: string,
  ): Promise<void>;
}
