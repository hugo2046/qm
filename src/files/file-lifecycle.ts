import type { AuditLog } from "../audit/audit-log.ts";
import type { FileArtifact, FileArtifactStore } from "./file-artifact-store.ts";

export async function setFileEnabled(
  files: FileArtifactStore,
  artifact: FileArtifact,
  enabled: boolean,
  principalId: string,
  auditLog?: AuditLog,
): Promise<void> {
  if (!(await files.setEnabled(artifact.id, enabled))) return;
  auditLog?.record({
    at: Date.now(),
    principalId,
    action: enabled ? "file.restore" : "file.trash",
    resource: artifact.path,
    scopeLabel: artifact.ownerScopeId,
  });
}
