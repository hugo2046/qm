import { html, nothing, render } from "lit";
import { File, Image, Upload } from "lucide";
import { api, reportSigninRequired, type SigninRequired, withBase } from "./core-bridge";
import { errMessage } from "../../chassis/src/errors";
import { browserRenderableImage, fieldSelect, formatBytes, icon, relTime } from "./ui";
import { contextsState, ensureContexts, personalScopeId, scopeChip, scopeFilterControl } from "./contexts";
import { appState } from "./shell";
import { fileListNeedsAllPages } from "./file-list";
import { scopedSession, scopedViewTopbar } from "./session-scope";
import { focusDialogCancel, restoreDialogFocus, trapDialogFocus } from "./dialog-focus";

interface FileItem {
  id: string;
  name: string;
  mimetype: string;
  sizeBytes: number;
  direction: "in" | "out";
  createdAt: number;
  createdInScope?: string;
  ownerScopeId?: string;
  openable: boolean;
  canManage: boolean;
}
interface FileRow extends FileItem {
  kind: "Created" | "Uploaded" | "Shared";
}

const PAGE_SIZE = 60;
let fileRows: FileRow[] = [];
let filesNotice = "";
let filesScope: string | null = null;
let filesQuery = "";
let filesType: "all" | "image" | "document" | "other" = "all";
let filesOwnership: "all" | "owned" | "shared" = "all";
let filesSort: "newest" | "oldest" | "name" = "newest";
let filesDragActive = false;
let filesUploading = false;
let filesLoadingMore = false;
let filesNextCursor: string | null = null;
let filesHost: HTMLElement | null = null;
let filesRequestSeq = 0;
let filesLoadAllQueued = false;
let filesStatus: "active" | "trash" = "active";
let filesMutating: string | null = null;
let trashCandidate: FileRow | null = null;
let trashOpener: HTMLElement | null = null;

function fileScope(f: FileItem): string | null {
  return f.createdInScope ?? (f.ownerScopeId?.startsWith("personal:") ? f.ownerScopeId : null) ?? personalScopeId();
}

function typeOf(f: FileItem): "image" | "document" | "other" {
  if (browserRenderableImage(f.mimetype)) return "image";
  if (f.mimetype.startsWith("text/") || /(?:pdf|document|sheet|presentation|json|xml|csv)/i.test(f.mimetype))
    return "document";
  return "other";
}

function selectControl(
  label: string,
  value: string,
  options: Array<[string, string]>,
  onChange: (value: string) => void,
) {
  return html`<label class="list-select"
    ><span>${label}</span>${fieldSelect({
      compact: true,
      value,
      onChange,
      options: options.map(([v, text]) => html`<option value=${v}>${text}</option>`),
    })}</label
  >`;
}

function visibleFiles(): FileRow[] {
  const q = filesQuery.trim().toLowerCase();
  return fileRows
    .filter((f) => !filesScope || fileScope(f) === filesScope)
    .filter(
      (f) =>
        filesStatus === "trash" || filesOwnership === "all" || (filesOwnership === "shared") === (f.kind === "Shared"),
    )
    .filter((f) => filesType === "all" || typeOf(f) === filesType)
    .filter((f) => !q || `${f.name} ${f.mimetype}`.toLowerCase().includes(q))
    .sort((a, b) => {
      if (filesSort === "name") return a.name.localeCompare(b.name);
      if (filesSort === "oldest") return a.createdAt - b.createdAt;
      return b.createdAt - a.createdAt;
    });
}

function drawFiles(loading = false): void {
  if (appState.currentView !== "files" || !appState.mainEl) return;
  if (!filesHost || filesHost.parentElement !== appState.mainEl) {
    filesHost = document.createElement("div");
    filesHost.className = "pane files-page";
    appState.mainEl.replaceChildren(filesHost);
  }
  const visible = visibleFiles();
  const filtered = Boolean(
    filesScope || filesQuery.trim() || filesType !== "all" || (filesStatus === "active" && filesOwnership !== "all"),
  );
  let dropLabel = "Drop files here or choose files";
  if (filesDragActive) dropLabel = "Drop files";
  else if (filesUploading) dropLabel = "Uploading…";
  const status = filesNotice || (loading && !fileRows.length ? "Loading files…" : "");
  const uploadTarget = filesScope ?? personalScopeId();
  const scoped = Boolean(scopedSession.active);
  let emptyLabel = "No files yet. Upload one here or ask the agent to create one.";
  if (filesStatus === "trash") emptyLabel = "Trash is empty.";
  if (filtered) emptyLabel = "No files match these filters.";
  filesHost.classList.toggle("scoped-view", scoped);
  render(
    html`
      ${scopedViewTopbar("files", drawFiles)}
      <div class="list-page-head">
        <div>
          <h1 class="pane-title">Files</h1>
          <div class="pane-subtitle">
            ${filesStatus === "trash" ? "Your files in Trash can be restored" : "Files created, uploaded, or shared with you"}
          </div>
        </div>
        <div class="list-page-actions">
          ${
            scoped
              ? nothing
              : scopeFilterControl(filesScope, (s) => {
                  if (filesScope !== s) filesNotice = "";
                  filesScope = s;
                  fileRows = [];
                  filesNextCursor = null;
                  void loadFiles(appState.viewRenderSeq);
                })
          }${
            filesStatus === "active"
              ? html`<button class="btn primary" type="button" ?disabled=${filesUploading} @click=${pickFiles}>
                  ${icon(Upload, 15)}<span>Upload</span>
                </button>`
              : nothing
          }
        </div>
      </div>
      <div class="actions" role="group" aria-label="File status">
        <button
          class="btn ${filesStatus === "active" ? "primary" : ""}"
          type="button"
          aria-pressed=${filesStatus === "active"}
          @click=${() => switchFilesStatus("active")}
        >
          Files
        </button>
        <button
          class="btn ${filesStatus === "trash" ? "primary" : ""}"
          type="button"
          aria-pressed=${filesStatus === "trash"}
          @click=${() => switchFilesStatus("trash")}
        >
          Trash
        </button>
      </div>
      ${status ? html`<div class="status" aria-live="polite">${status}</div>` : nothing}
      ${
        filesStatus === "active"
          ? html`<button
              class="file-drop ${filesDragActive ? "dragging" : ""}"
              type="button"
              ?disabled=${filesUploading}
              @click=${pickFiles}
              @dragenter=${onFileDrag}
              @dragover=${onFileDrag}
              @dragleave=${onFileDragLeave}
              @drop=${onFileDrop}
            >
              ${icon(Upload, 18)}<span>${dropLabel}</span>${uploadTarget ? scopeChip(uploadTarget) : nothing}
            </button>`
          : nothing
      }
      <div class="list-toolbar">
        <label class="list-search"
          ><span class="sr-only">Search files</span
          ><input
            type="search"
            aria-label="Search files"
            placeholder="Search file names and types…"
            .value=${filesQuery}
            @input=${(e: Event) => {
              filesQuery = (e.currentTarget as HTMLInputElement).value;
              drawFiles();
              void loadAllFiles();
            }}
        /></label>
        ${
          filesStatus === "active"
            ? selectControl(
                "Ownership",
                filesOwnership,
                [
                  ["all", "All files"],
                  ["owned", "Yours"],
                  ["shared", "Shared"],
                ],
                (v) => {
                  filesOwnership = v as typeof filesOwnership;
                  drawFiles();
                  void loadAllFiles();
                },
              )
            : nothing
        }
        ${selectControl(
          "Type",
          filesType,
          [
            ["all", "All types"],
            ["image", "Images"],
            ["document", "Documents"],
            ["other", "Other"],
          ],
          (v) => {
            filesType = v as typeof filesType;
            drawFiles();
            void loadAllFiles();
          },
        )}
        ${selectControl(
          "Sort",
          filesSort,
          [
            ["newest", "Newest"],
            ["oldest", "Oldest"],
            ["name", "Name"],
          ],
          (v) => {
            filesSort = v as typeof filesSort;
            drawFiles();
            void loadAllFiles();
          },
        )}
      </div>
      ${visible.length ? html`<div class="list-rows file-list">${visible.map(fileRow)}</div>` : html`<div class="empty compact">${emptyLabel}</div>`}
      ${filesNextCursor ? html`<div class="list-footer"><button class="btn" type="button" ?disabled=${filesLoadingMore} @click=${() => void loadMoreFiles()}>${filesLoadingMore ? "Loading…" : "Load more"}</button></div>` : nothing}
      ${trashCandidate ? trashDialog(trashCandidate) : nothing}
    `,
    filesHost,
  );
  filesHost.querySelectorAll<HTMLElement>(":scope > :not(.project-dialog-backdrop)").forEach((element) => {
    element.inert = Boolean(trashCandidate);
  });
}

function fileRow(f: FileRow) {
  const contentUrl = withBase(`/api/files/${encodeURIComponent(f.id)}/content`);
  const isImage = f.openable && browserRenderableImage(f.mimetype);
  let availability = f.openable
    ? html`<a class="btn compact" href=${contentUrl} target="_blank" rel="noreferrer">Open</a>`
    : html`<span>Unavailable</span>`;
  if (filesStatus === "trash") availability = html``;
  let actionLabel = filesStatus === "trash" ? "Restore" : "Move to Trash";
  if (filesMutating === f.id) actionLabel = "Saving…";
  return html`<article class="list-row file-row">
    <span class="file-row-icon">${icon(isImage ? Image : File, 17)}</span>
    <span class="list-row-title"><span>${f.name}</span><span class="file-row-type">${f.mimetype}</span></span>
    <span class="list-row-meta"
      >${scopeChip(fileScope(f))}<span class="badge">${f.kind}</span><span>${formatBytes(f.sizeBytes)}</span
      ><span>${relTime(f.createdAt)}</span>${availability}
      ${f.canManage ? html`<button class="btn compact" type="button" data-file-id=${f.id} ?disabled=${Boolean(filesMutating)} @click=${(event: MouseEvent) => fileAction(f, event.currentTarget as HTMLElement)}>${actionLabel}</button>` : nothing}</span
    >
  </article>`;
}

function switchFilesStatus(status: typeof filesStatus): void {
  if (filesStatus === status) return;
  filesStatus = status;
  filesNotice = "";
  fileRows = [];
  filesNextCursor = null;
  trashCandidate = null;
  trashOpener = null;
  void loadFiles(appState.viewRenderSeq);
}

function closeTrashDialog(): void {
  const opener = trashOpener;
  trashCandidate = null;
  trashOpener = null;
  drawFiles();
  restoreDialogFocus(opener, () => filesHost?.querySelector<HTMLElement>(".list-search input"));
}

function trashDialog(file: FileRow) {
  return html`<div
    class="project-dialog-backdrop"
    @click=${(event: MouseEvent) => event.target === event.currentTarget && closeTrashDialog()}
  >
    <div
      class="project-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="file-trash-title"
      aria-describedby="file-trash-impact"
      @keydown=${(event: KeyboardEvent) => trapDialogFocus(event, closeTrashDialog)}
    >
      <div class="project-dialog-head"><h2 id="file-trash-title">Move ${file.name} to Trash?</h2></div>
      <p id="file-trash-impact">
        You can restore this file from Trash. It will no longer be available to you or people it was shared with.
        Downloaded copies and existing workspace copies are not removed.
      </p>
      <div class="project-dialog-actions actions">
        <button class="btn" type="button" data-dialog-cancel @click=${closeTrashDialog}>Cancel</button>
        <button class="btn danger" type="button" @click=${() => void mutateFile(file, "active")}>Move to Trash</button>
      </div>
    </div>
  </div>`;
}

function fileAction(file: FileRow, opener: HTMLElement): void {
  if (!file.canManage || filesMutating) return;
  if (filesStatus === "trash") return void mutateFile(file, "trash");
  trashCandidate = file;
  trashOpener = opener;
  drawFiles();
  if (filesHost) focusDialogCancel(filesHost);
}

async function mutateFile(file: FileRow, status: typeof filesStatus): Promise<void> {
  if (!file.canManage || filesMutating) return;
  const scope = filesScope;
  trashCandidate = null;
  trashOpener = null;
  filesMutating = file.id;
  filesNotice = "";
  drawFiles();
  filesHost?.querySelector<HTMLElement>(".list-search input")?.focus();
  try {
    await api(`/api/files/${encodeURIComponent(file.id)}${status === "trash" ? "/restore" : ""}`, {
      method: status === "trash" ? "POST" : "DELETE",
    });
    if (appState.currentView !== "files") return;
    await loadFiles(appState.viewRenderSeq);
  } catch (e) {
    if (appState.currentView !== "files" || scope !== filesScope || status !== filesStatus) return;
    filesNotice = errMessage(e, status === "trash" ? "Failed to restore file." : "Failed to move file to Trash.");
  } finally {
    filesMutating = null;
    drawFiles();
  }
}

async function fileSha256(file: globalThis.File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function uploadOne(file: globalThis.File): Promise<void> {
  const scope = filesScope ?? personalScopeId();
  const q = new URLSearchParams();
  if (scope) q.set("scope", scope);
  q.set("sha", await fileSha256(file));
  q.set("name", file.name || "file");
  const r = await fetch(withBase(`/api/files/upload?${q.toString()}`), {
    method: "POST",
    headers: { "content-type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!r.ok) {
    const text = await r.text();
    let message = `Upload failed (${r.status})`;
    try {
      const parsed = JSON.parse(text) as { message?: string; error?: string } & SigninRequired;
      if (r.status === 401) reportSigninRequired(parsed);
      message = parsed.message ?? parsed.error ?? message;
    } catch {
      if (text.trim()) message = text.trim();
    }
    throw new Error(message);
  }
}

async function uploadFiles(files: globalThis.File[]): Promise<void> {
  const picked = files.filter((f) => f.size >= 0);
  if (!picked.length || filesUploading || filesStatus === "trash") return;
  filesUploading = true;
  filesNotice = `Uploading ${picked.length} ${picked.length === 1 ? "file" : "files"}…`;
  drawFiles();
  let uploaded = 0;
  try {
    for (const file of picked) {
      await uploadOne(file);
      uploaded++;
    }
    filesNotice = `Uploaded ${picked.length} ${picked.length === 1 ? "file" : "files"}.`;
    await loadFiles(appState.viewRenderSeq);
  } catch (e) {
    filesNotice = `${uploaded ? `Uploaded ${uploaded} of ${picked.length}. ` : ""}${errMessage(e, "Upload failed.")}`;
    if (uploaded) await loadFiles(appState.viewRenderSeq);
    else drawFiles();
  } finally {
    filesUploading = false;
    filesDragActive = false;
    drawFiles();
  }
}

function pickFiles(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.onchange = () => void uploadFiles(Array.from(input.files ?? []));
  input.click();
}
function hasFiles(e: DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes("Files");
}
function onFileDrag(e: DragEvent): void {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (!filesDragActive) {
    filesDragActive = true;
    drawFiles();
  }
}
function onFileDragLeave(e: DragEvent): void {
  if (!hasFiles(e)) return;
  const current = e.currentTarget as HTMLElement;
  if (e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) return;
  filesDragActive = false;
  drawFiles();
}
function onFileDrop(e: DragEvent): void {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.stopPropagation();
  filesDragActive = false;
  void uploadFiles(Array.from(e.dataTransfer?.files ?? []));
}

function rowsFromPage(r: { owned?: FileItem[]; shared?: FileItem[] }): FileRow[] {
  return [
    ...(r.owned ?? []).map((f): FileRow => ({ ...f, kind: f.direction === "out" ? "Created" : "Uploaded" })),
    ...(r.shared ?? []).map((f): FileRow => ({ ...f, kind: "Shared" })),
  ];
}

async function fetchFilePage(
  cursor?: string,
  scope = filesScope,
  status = filesStatus,
): Promise<{ rows: FileRow[]; nextCursor: string | null }> {
  const q = new URLSearchParams({ limit: String(PAGE_SIZE), status });
  if (cursor) q.set("cursor", cursor);
  if (scope) q.set("scope", scope);
  const r = await api<{ owned?: FileItem[]; shared?: FileItem[]; nextCursor?: string }>(`/api/files?${q.toString()}`);
  return { rows: rowsFromPage(r), nextCursor: r.nextCursor ?? null };
}

async function loadMoreFiles(): Promise<void> {
  if (!filesNextCursor || filesLoadingMore) return;
  const requestSeq = filesRequestSeq;
  const scope = filesScope;
  const status = filesStatus;
  const viewSeq = appState.viewRenderSeq;
  filesLoadingMore = true;
  drawFiles();
  try {
    const page = await fetchFilePage(filesNextCursor, scope, status);
    if (requestSeq !== filesRequestSeq || viewSeq !== appState.viewRenderSeq || appState.currentView !== "files")
      return;
    const byId = new Map(fileRows.map((f) => [f.id, f]));
    for (const row of page.rows) byId.set(row.id, row);
    fileRows = [...byId.values()];
    filesNextCursor = page.nextCursor;
  } catch (e) {
    if (requestSeq !== filesRequestSeq) return;
    filesNotice = errMessage(e, "Failed to load more files.");
  }
  if (requestSeq !== filesRequestSeq) return;
  filesLoadingMore = false;
  drawFiles();
  if (filesLoadAllQueued) {
    filesLoadAllQueued = false;
    void loadAllFiles();
  }
}

async function loadAllFiles(): Promise<void> {
  if (!fileListNeedsAllPages({ query: filesQuery, type: filesType, ownership: filesOwnership, sort: filesSort }))
    return;
  if (filesLoadingMore) {
    filesLoadAllQueued = true;
    return;
  }
  const requestSeq = filesRequestSeq;
  const scope = filesScope;
  const status = filesStatus;
  const viewSeq = appState.viewRenderSeq;
  filesLoadingMore = true;
  drawFiles();
  try {
    while (filesNextCursor && requestSeq === filesRequestSeq) {
      const page = await fetchFilePage(filesNextCursor, scope, status);
      if (requestSeq !== filesRequestSeq || viewSeq !== appState.viewRenderSeq || appState.currentView !== "files")
        return;
      const byId = new Map(fileRows.map((file) => [file.id, file]));
      for (const row of page.rows) byId.set(row.id, row);
      fileRows = [...byId.values()];
      filesNextCursor = page.nextCursor;
    }
  } catch (e) {
    if (requestSeq !== filesRequestSeq) return;
    filesNotice = errMessage(e, "Failed to load all matching files.");
  }
  if (requestSeq !== filesRequestSeq) return;
  filesLoadAllQueued = false;
  filesLoadingMore = false;
  drawFiles();
}

async function loadFiles(seq: number): Promise<void> {
  const requestSeq = ++filesRequestSeq;
  const scope = filesScope;
  const status = filesStatus;
  filesLoadAllQueued = false;
  filesLoadingMore = false;
  await ensureContexts();
  if (requestSeq !== filesRequestSeq || seq !== appState.viewRenderSeq || appState.currentView !== "files") return;
  drawFiles(true);
  try {
    const page = await fetchFilePage(undefined, scope, status);
    if (requestSeq !== filesRequestSeq || seq !== appState.viewRenderSeq || appState.currentView !== "files") return;
    fileRows = page.rows;
    filesNextCursor = page.nextCursor;
    void loadAllFiles();
  } catch (e) {
    if (requestSeq !== filesRequestSeq || seq !== appState.viewRenderSeq || appState.currentView !== "files") return;
    filesNotice = errMessage(e, "Failed to load files.");
  }
  drawFiles();
}

export async function renderFiles(): Promise<void> {
  if (appState.currentView !== "files") return;
  trashCandidate = null;
  trashOpener = null;
  if (scopedSession.active) {
    if (filesScope !== scopedSession.active.scopeId) {
      filesScope = scopedSession.active.scopeId;
      fileRows = [];
      filesNextCursor = null;
    }
    contextsState.selected = null;
  } else if (contextsState.selected) {
    filesScope = contextsState.selected;
    fileRows = [];
    filesNextCursor = null;
    contextsState.selected = null;
  }
  const seq = appState.viewRenderSeq;
  filesNotice = "";
  filesNextCursor = null;
  await loadFiles(seq);
}
