import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createServer } from "vite";

test("files trash interactions preserve authorization, focus, failures and current view", async (t) => {
  const dom = new JSDOM('<!doctype html><div id="app"></div><main id="main"></main>', {
    url: "http://localhost/?view=files",
  });
  Object.defineProperty(dom.window, "matchMedia", {
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    history: dom.window.history,
    localStorage: dom.window.localStorage,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    customElements: dom.window.customElements,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  };
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const file = {
    id: "owned",
    name: "report.txt",
    mimetype: "text/plain",
    sizeBytes: 10,
    direction: "out",
    createdAt: 1,
    ownerScopeId: "personal:owner",
    openable: true,
    canManage: true,
  };
  const shared = { ...file, id: "shared", name: "shared.txt", canManage: false };
  const calls: { method: string; path: string }[] = [];
  let response: (method: string, path: string) => Promise<Response> = async (_method, path) =>
    Response.json(
      new URL(path, "http://localhost").searchParams.get("status") === "trash"
        ? { owned: [{ ...file, openable: false }], shared: [] }
        : { owned: [file], shared: [shared] },
    );
  globalThis.fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path.startsWith("/api/files")) {
      calls.push({ method, path });
      return response(method, path);
    }
    if (path === "/api/sessions") return Response.json({ sessions: [] });
    if (path === "/api/contexts") return Response.json({ contexts: [] });
    throw new Error(`Unexpected request: ${method} ${path}`);
  };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const button = (label: string, root: ParentNode = document) => {
    const match = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);
    assert.ok(match, `Missing ${label} button`);
    return match;
  };
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { contextsState } = await vite.ssrLoadModule("/src/contexts.ts");
    const { renderFiles } = await vite.ssrLoadModule("/src/files.ts");
    appState.me = { user: "owner", org: "acme" };
    appState.currentView = "files";
    appState.mainEl = document.querySelector("#main");
    contextsState.list = [];
    contextsState.loaded = true;
    contextsState.loadedAt = Date.now();
    await renderFiles();

    await t.test("only server-authorized rows can be trashed and cancellation restores focus", async () => {
      const rows = [...document.querySelectorAll(".file-row")];
      assert.equal(rows.length, 2);
      assert.equal(rows[1]!.querySelectorAll("button").length, 0);
      const opener = button("Move to Trash", rows[0]);
      opener.focus();
      opener.click();
      await settle();
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      assert.ok(dialog);
      assert.match(dialog.textContent ?? "", /report\.txt/);
      assert.match(dialog.textContent ?? "", /restore/i);
      assert.match(dialog.textContent ?? "", /downloaded copies/i);
      assert.match(dialog.textContent ?? "", /existing workspace copies/i);
      const cancel = button("Cancel", dialog);
      assert.equal(document.activeElement, cancel);
      cancel.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
      );
      assert.equal(document.activeElement, button("Move to Trash", dialog));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await settle();
      assert.equal(document.querySelector('[role="dialog"]'), null);
      assert.equal(document.activeElement, opener);
      assert.equal(calls.filter((call) => call.method !== "GET").length, 0);
    });

    await t.test("a failed deletion retains the row and disables duplicate operations", async () => {
      let finish!: (r: Response) => void;
      response = async (method) =>
        method === "DELETE"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ owned: [file], shared: [shared] });
      button("Move to Trash").click();
      await settle();
      button("Move to Trash", document.querySelector('[role="dialog"]')!).click();
      await settle();
      assert.equal(document.querySelector<HTMLButtonElement>(".file-row button")!.disabled, true);
      assert.equal(document.activeElement, document.querySelector(".list-search input"));
      finish(Response.json({ message: "Delete denied" }, { status: 403 }));
      await settle();
      assert.equal(document.querySelectorAll(".file-row").length, 2);
      assert.match(document.body.textContent ?? "", /Delete denied/);
    });

    await t.test("trash hides upload and open, ignores the shared filter, restores and refreshes", async () => {
      const ownership = document.querySelector<HTMLSelectElement>(".list-select select")!;
      ownership.value = "shared";
      ownership.dispatchEvent(new Event("change", { bubbles: true }));
      response = async (method, path) =>
        method === "POST"
          ? Response.json({ ok: true })
          : Response.json(
              new URL(path, "http://localhost").searchParams.get("status") === "trash"
                ? { owned: [{ ...file, openable: false }], shared: [] }
                : { owned: [file], shared: [shared] },
            );
      button("Trash").click();
      await settle();
      assert.equal(document.querySelectorAll(".file-row").length, 1);
      assert.equal(document.querySelector(".file-drop"), null);
      assert.equal(document.querySelector(".file-row a"), null);
      const before = calls.length;
      button("Restore").click();
      await settle();
      assert.deepEqual(calls[before], { method: "POST", path: "/api/files/owned/restore" });
      assert.ok(calls.slice(before + 1).some((call) => call.method === "GET" && call.path.includes("status=trash")));
    });

    await t.test("a stale active response cannot overwrite trash", async () => {
      let finish!: (r: Response) => void;
      response = async (_method, path) =>
        new URL(path, "http://localhost").searchParams.get("status") === "active"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ owned: [{ ...file, name: "trashed.txt", openable: false }], shared: [] });
      button("Files").click();
      await settle();
      button("Trash").click();
      await settle();
      finish(Response.json({ owned: [{ ...file, name: "stale.txt" }], shared: [] }));
      await settle();
      assert.match(document.querySelector(".file-row")?.textContent ?? "", /trashed\.txt/);
      assert.doesNotMatch(document.body.textContent ?? "", /stale\.txt/);
    });

    await t.test("restore failure leaves the file and server error visible", async () => {
      response = async () => Response.json({ message: "Restore denied" }, { status: 403 });
      button("Restore").click();
      await settle();
      assert.match(document.querySelector(".file-row")?.textContent ?? "", /trashed\.txt/);
      assert.match(document.body.textContent ?? "", /Restore denied/);
      assert.equal(button("Restore").disabled, false);
    });

    await t.test("a mutation completing after a status switch refreshes the selected status", async () => {
      let finish!: (r: Response) => void;
      response = async (method) =>
        method === "POST"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ owned: [file], shared: [shared] });
      button("Restore").click();
      await settle();
      button("Files").click();
      await settle();
      const before = calls.length;
      finish(Response.json({ ok: true }));
      await settle();
      assert.ok(calls.slice(before).some((call) => call.method === "GET" && call.path.includes("status=active")));
      assert.equal(
        document.querySelector('[aria-label="File status"] button[aria-pressed="true"]')?.textContent?.trim(),
        "Files",
      );
    });

    await t.test("scope switches discard stale pages and keep trash filtering", async () => {
      contextsState.list = [
        { scopeId: "personal:owner", kind: "personal", name: "Personal", sessionCount: 0, lastActivityAt: null },
        {
          scopeId: "project:next",
          kind: "project",
          name: "Next",
          sessionCount: 0,
          lastActivityAt: null,
          project: { id: "next", name: "Next", ownerId: "owner", memberIds: [], members: [] },
        },
      ];
      response = async () => Response.json({ owned: [file], shared: [] });
      button("Trash").click();
      await settle();
      response = async () => Response.json({ message: "Restore failed in previous scope" }, { status: 403 });
      button("Restore").click();
      await settle();
      assert.match(document.body.textContent ?? "", /Restore failed in previous scope/);
      let finish!: (r: Response) => void;
      response = async (_method, path) =>
        new URL(path, "http://localhost").searchParams.get("scope") === "personal:owner"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({
              owned: [{ ...file, name: "current-scope.txt", createdInScope: "project:next" }],
              shared: [],
            });
      button("Personal", document.querySelector(".scope-filter")!).click();
      await settle();
      button("Next", document.querySelector(".scope-filter")!).click();
      await settle();
      finish(Response.json({ owned: [{ ...file, name: "old-scope.txt" }], shared: [] }));
      await settle();
      assert.match(document.querySelector(".file-row")?.textContent ?? "", /current-scope\.txt/);
      assert.doesNotMatch(document.body.textContent ?? "", /old-scope\.txt/);
      assert.doesNotMatch(document.body.textContent ?? "", /Restore failed in previous scope/);
      assert.ok(calls.at(-1)!.path.includes("status=trash"));
    });

    for (const succeeds of [true, false]) {
      await t.test(
        `returning to files before a pending restore ${succeeds ? "succeeds" : "fails"} unlocks the current page`,
        async () => {
          const scopedFile = { ...file, createdInScope: "project:next", openable: false };
          let completed = false;
          let finish!: (r: Response) => void;
          response = async (method) =>
            method === "POST"
              ? new Promise((resolve) => {
                  finish = resolve;
                })
              : Response.json({ owned: completed && succeeds ? [] : [scopedFile], shared: [] });
          await renderFiles();
          button("Restore").click();
          await settle();
          appState.currentView = "contexts";
          appState.viewRenderSeq++;
          appState.mainEl.replaceChildren(document.createTextNode("Contexts"));
          appState.currentView = "files";
          appState.viewRenderSeq++;
          await renderFiles();
          assert.equal(document.querySelector<HTMLButtonElement>(".file-row button")!.disabled, true);
          completed = true;
          finish(
            succeeds
              ? Response.json({ ok: true })
              : Response.json({ message: "Restore failed after return" }, { status: 403 }),
          );
          await settle();
          assert.equal(document.querySelector(".file-row button:disabled"), null);
          assert.doesNotMatch(document.body.textContent ?? "", /Saving…/);
          if (succeeds) assert.equal(document.querySelector(".file-row"), null);
          else {
            assert.match(document.querySelector(".file-row")?.textContent ?? "", /report\.txt/);
            assert.match(document.body.textContent ?? "", /Restore failed after return/);
          }
        },
      );
    }

    await t.test("navigation invalidates a pending mutation without refreshing the departed page", async () => {
      let finish!: (r: Response) => void;
      response = async () =>
        new Promise((resolve) => {
          finish = resolve;
        });
      button("Restore").click();
      await settle();
      appState.currentView = "contexts";
      appState.viewRenderSeq++;
      const before = calls.length;
      finish(Response.json({ ok: true }));
      await settle();
      assert.equal(calls.length, before);
    });
  } finally {
    await vite.close();
    dom.window.close();
  }
});
