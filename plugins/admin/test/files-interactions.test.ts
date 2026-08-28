import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

test("admin file trash actions and navigation use the current status and scope", async (t) => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8").replaceAll(
    "__ADMIN_BASE__",
    "/admin",
  );
  const file = {
    id: "file-1",
    scopeId: "personal:alice",
    name: "report.txt",
    path: "report.txt",
    mimetype: "text/plain",
    size: 10,
    createdAt: 1,
    openable: true,
  };
  const calls: { method: string; path: string }[] = [];
  let respond: (method: string, path: string) => Promise<Response> = async (_method, path) =>
    Response.json({ files: [{ ...file, openable: !path.includes("status=trash") }] });
  let opener: Element | null = null;
  const dom = new JSDOM(html, {
    url: "http://localhost/admin/files?scope=personal%3Aalice",
    runScripts: "dangerously",
    beforeParse(window) {
      window.matchMedia = () =>
        ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
      Object.defineProperty(window.HTMLDialogElement.prototype, "showModal", {
        value(this: HTMLDialogElement) {
          opener = window.document.activeElement;
          this.open = true;
        },
      });
      Object.defineProperty(window.HTMLDialogElement.prototype, "close", {
        value(this: HTMLDialogElement) {
          this.open = false;
          (opener as HTMLElement | null)?.focus();
        },
      });
      window.fetch = async (input, init) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        calls.push({ method, path });
        if (path === "/admin/api/me") return Response.json({ principal: "admin", org: "acme", isAdmin: true });
        if (path === "/admin/api/scopes") return Response.json({ scopes: [] });
        if (path.startsWith("/admin/api/files")) return respond(method, path);
        return Response.json({});
      };
    },
  });
  const document = dom.window.document;
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const button = (label: string, root: ParentNode = document) => {
    const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === label,
    );
    assert.ok(found, `Missing ${label} button`);
    return found;
  };
  try {
    await settle();
    await t.test("file deletion confirmation can cancel without downloading or mutating", async () => {
      const remove = button("Move to Trash");
      assert.equal(remove.closest('[role="button"], a'), null);
      remove.focus();
      remove.click();
      await settle();
      const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
      assert.equal(dialog.open, true);
      assert.match(dialog.textContent ?? "", /report\.txt/);
      assert.match(dialog.textContent ?? "", /restore/i);
      assert.match(dialog.textContent ?? "", /downloaded copies/i);
      assert.match(dialog.textContent ?? "", /existing workspace copies/i);
      assert.equal(document.activeElement, button("Cancel", dialog));
      dialog.dispatchEvent(new dom.window.Event("cancel", { cancelable: true }));
      await settle();
      assert.equal(dialog.open, false);
      assert.equal(document.activeElement, remove);
      assert.equal(
        calls.some((call) => call.method !== "GET" || call.path.includes("/read")),
        false,
      );
    });
    await t.test("failed mutations leave the row and error visible, with duplicate actions disabled", async () => {
      let finish!: (r: Response) => void;
      respond = async (method) =>
        method === "DELETE"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ files: [file] });
      button("Move to Trash").click();
      button("Move to Trash", document.querySelector("dialog")!).click();
      await settle();
      assert.equal(document.querySelector<HTMLButtonElement>(".file-action")!.disabled, true);
      finish(Response.json({ message: "Cannot trash file" }, { status: 403 }));
      await settle();
      assert.match(document.querySelector("#view-data")?.textContent ?? "", /report\.txt/);
      assert.match(document.querySelector("#view-data")?.textContent ?? "", /Cannot trash file/);
    });
    await t.test("trash removes all content actions, restores and refreshes its own cache", async () => {
      respond = async (method, path) =>
        method === "POST"
          ? Response.json({ ok: true })
          : Response.json({ files: [{ ...file, openable: !path.includes("status=trash") }] });
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      assert.equal(new URL(dom.window.location.href).searchParams.get("status"), "trash");
      assert.equal(button("Trash", document.querySelector("#shellbar")!).getAttribute("aria-pressed"), "true");
      assert.equal(button("Files", document.querySelector("#shellbar")!).getAttribute("aria-pressed"), "false");
      assert.equal(document.querySelector(".file-upload"), null);
      assert.equal(document.querySelector(".file-open"), null);
      assert.equal(document.querySelector(".file-thumb img"), null);
      const before = calls.length;
      button("Restore").click();
      await settle();
      assert.deepEqual(calls[before], { method: "POST", path: "/admin/api/files/file-1/restore" });
      assert.ok(calls.slice(before + 1).some((call) => call.path.includes("status=trash")));
    });
    await t.test("scope index, scope selection and back preserve trash", async () => {
      button("← Files", document.querySelector("#shellbar")!).click();
      await settle();
      const scopeLink = document.querySelector<HTMLAnchorElement>("#view-data a.dense-row")!;
      assert.ok(scopeLink);
      assert.equal(new URL(scopeLink.href).searchParams.get("status"), "trash");
      scopeLink.click();
      await settle();
      const url = new URL(dom.window.location.href);
      assert.equal(url.searchParams.get("scope"), "personal:alice");
      assert.equal(url.searchParams.get("status"), "trash");
    });
    await t.test("stale active response cannot replace a newer trash scope", async () => {
      let finishActive!: (r: Response) => void;
      respond = async (_method, path) =>
        path.includes("status=active")
          ? new Promise((resolve) => {
              finishActive = resolve;
            })
          : Response.json({ files: [{ ...file, name: "trashed.txt", openable: false }] });
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      finishActive(Response.json({ files: [{ ...file, name: "stale.txt" }] }));
      await settle();
      assert.match(document.querySelector("#view-data")?.textContent ?? "", /trashed\.txt/);
      assert.doesNotMatch(document.querySelector("#view-data")?.textContent ?? "", /stale\.txt/);
    });
    await t.test("restore errors retain the row and successful restoration refreshes the selected scope", async () => {
      respond = async () => Response.json({ message: "Restore denied" }, { status: 403 });
      button("Restore").click();
      await settle();
      assert.match(document.querySelector("#view-data")?.textContent ?? "", /Restore denied/);
      assert.equal(button("Restore").disabled, false);
      let finish!: (r: Response) => void;
      respond = async (method) =>
        method === "POST"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ files: [file] });
      button("Restore").click();
      await settle();
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      const before = calls.length;
      finish(Response.json({ ok: true }));
      await settle();
      assert.ok(calls.slice(before).some((call) => call.method === "GET" && call.path.includes("status=active")));
      assert.equal(new URL(dom.window.location.href).searchParams.get("status"), "active");
    });
    await t.test("file search remains available in trash", async () => {
      respond = async () => Response.json({ files: [{ ...file, openable: false }] });
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      const input = document.querySelector<HTMLInputElement>(".shell-search input")!;
      input.value = "missing";
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      assert.equal(document.querySelector("#view-data article.dense-row")?.classList.contains("hidden"), true);
      input.value = "report";
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      assert.equal(document.querySelector("#view-data article.dense-row")?.classList.contains("hidden"), false);
    });
    for (const succeeds of [false, true]) {
      await t.test(
        `returning to files before restore ${succeeds ? "succeeds" : "fails"} updates the current page`,
        async () => {
          let completed = false;
          let finish!: (r: Response) => void;
          respond = async (method) =>
            method === "POST"
              ? new Promise((resolve) => {
                  finish = resolve;
                })
              : Response.json({ files: completed && succeeds ? [] : [{ ...file, openable: false }] });
          button("Files", document.querySelector("#shellbar")!).click();
          await settle();
          button("Trash", document.querySelector("#shellbar")!).click();
          await settle();
          const previousNotice = document.querySelector('#view-data [role="status"]');
          button("Restore").click();
          await settle();
          button("Onboarding", document.querySelector("#tabs")!).click();
          await settle();
          dom.window.history.back();
          await settle();
          assert.equal(new URL(dom.window.location.href).searchParams.get("scope"), "personal:alice");
          assert.equal(new URL(dom.window.location.href).searchParams.get("status"), "trash");
          assert.notEqual(document.querySelector('#view-data [role="status"]'), previousNotice);
          assert.equal(button("Restore").disabled, true);
          completed = true;
          finish(
            succeeds
              ? Response.json({ ok: true })
              : Response.json({ message: "Restore failed after return" }, { status: 403 }),
          );
          await settle();
          if (succeeds) assert.equal(document.querySelector("#view-data article.dense-row"), null);
          else {
            assert.equal(button("Restore").disabled, false);
            assert.match(
              document.querySelector('#view-data [role="status"]')?.textContent ?? "",
              /Restore failed after return/,
            );
            assert.match(document.querySelector("#view-data article.dense-row")?.textContent ?? "", /report\.txt/);
          }
        },
      );
    }
    await t.test("a delayed list after returning cannot erase an earlier restore failure", async () => {
      let delayList = false;
      let finishRestore!: (r: Response) => void;
      let finishList!: (r: Response) => void;
      respond = async (method) => {
        if (method === "POST")
          return new Promise((resolve) => {
            finishRestore = resolve;
          });
        if (delayList)
          return new Promise((resolve) => {
            finishList = resolve;
          });
        return Response.json({ files: [{ ...file, openable: false }] });
      };
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      button("Restore").click();
      await settle();
      button("Onboarding", document.querySelector("#tabs")!).click();
      await settle();
      delayList = true;
      dom.window.history.back();
      await settle();
      assert.equal(new URL(dom.window.location.href).searchParams.get("scope"), "personal:alice");
      assert.equal(new URL(dom.window.location.href).searchParams.get("status"), "trash");
      assert.ok(finishList);
      finishRestore(Response.json({ message: "Restore denied before list completed" }, { status: 403 }));
      await settle();
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Restore denied before list completed/,
      );
      delayList = false;
      finishList(Response.json({ files: [{ ...file, openable: false }] }));
      await settle();
      assert.match(document.querySelector("#view-data article.dense-row")?.textContent ?? "", /report\.txt/);
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Restore denied before list completed/,
      );
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      assert.doesNotMatch(
        document.querySelector("#view-data")?.textContent ?? "",
        /Restore denied before list completed/,
      );
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Restore denied before list completed/,
      );
      button("← Files", document.querySelector("#shellbar")!).click();
      await settle();
      assert.equal(new URL(dom.window.location.href).searchParams.get("scope"), "org:acme");
      assert.doesNotMatch(
        document.querySelector("#view-data")?.textContent ?? "",
        /Restore denied before list completed/,
      );
      dom.window.history.back();
      await settle();
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Restore denied before list completed/,
      );
      button("Restore").click();
      await settle();
      assert.doesNotMatch(
        document.querySelector("#view-data")?.textContent ?? "",
        /Restore denied before list completed/,
      );
      finishRestore(Response.json({ ok: true }));
      await settle();
    });
    await t.test("a pending restore failure does not leak into another scope", async () => {
      let finish!: (r: Response) => void;
      respond = async (method) =>
        method === "POST"
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Response.json({ files: [{ ...file, openable: false }] });
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      button("Restore").click();
      await settle();
      button("← Files", document.querySelector("#shellbar")!).click();
      await settle();
      finish(Response.json({ message: "Old scope restore failed" }, { status: 403 }));
      await settle();
      assert.equal(new URL(dom.window.location.href).searchParams.get("scope"), "org:acme");
      assert.doesNotMatch(document.querySelector("#view-data")?.textContent ?? "", /Old scope restore failed/);
      assert.equal(document.querySelector(".file-action:disabled"), null);
    });
    await t.test("a failed list refresh after restoration replaces loading with a current file error", async () => {
      let restored = false;
      respond = async (method) => {
        if (method === "POST") {
          restored = true;
          return Response.json({ ok: true });
        }
        if (restored) throw new dom.window.TypeError("Network disconnected during list refresh");
        return Response.json({ files: [{ ...file, openable: false }] });
      };
      document.querySelector<HTMLAnchorElement>("#view-data a.dense-row")!.click();
      await settle();
      button("Restore").click();
      await settle();
      assert.equal(document.querySelector("#view-data .loadingline"), null);
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Network disconnected during list refresh/,
      );
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /File restored, but the list could not be refreshed/,
      );
      assert.match(
        document.querySelector('#view-data [role="status"]')?.textContent ?? "",
        /Select Files or Trash to retry/,
      );
      assert.equal(button("Trash", document.querySelector("#shellbar")!).disabled, false);
      respond = async () => Response.json({ files: [{ ...file, openable: false }] });
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      assert.match(document.querySelector("#view-data article.dense-row")?.textContent ?? "", /report\.txt/);
      assert.doesNotMatch(
        document.querySelector("#view-data")?.textContent ?? "",
        /Network disconnected|could not be refreshed/,
      );
    });
    await t.test("an old refresh failure cannot replace a newer successfully loaded file view", async () => {
      let restored = false;
      let refreshRequested = false;
      let rejectRefresh!: (error: Error) => void;
      respond = async (method) => {
        if (method === "POST") {
          restored = true;
          return Response.json({ ok: true });
        }
        if (restored && !refreshRequested) {
          refreshRequested = true;
          return new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          });
        }
        return Response.json({ files: [{ ...file, name: "fresh.txt", openable: false }] });
      };
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      button("Restore").click();
      await settle();
      assert.ok(document.querySelector("#view-data .loadingline"));
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Trash", document.querySelector("#shellbar")!).click();
      await settle();
      rejectRefresh(new dom.window.TypeError("Old refresh disconnected"));
      await settle();
      assert.match(document.querySelector("#view-data article.dense-row")?.textContent ?? "", /fresh\.txt/);
      assert.doesNotMatch(
        document.querySelector("#view-data")?.textContent ?? "",
        /Old refresh disconnected|could not be refreshed/,
      );
      assert.equal(document.querySelector("#view-data .loadingline"), null);
    });
    await t.test("a file response arriving after navigation cannot paint another view", async () => {
      let finish!: (r: Response) => void;
      respond = async () =>
        new Promise((resolve) => {
          finish = resolve;
        });
      button("Files", document.querySelector("#shellbar")!).click();
      await settle();
      button("Onboarding", document.querySelector("#tabs")!).click();
      await settle();
      finish(Response.json({ files: [{ ...file, name: "stale-navigation.txt" }] }));
      await settle();
      assert.equal(document.querySelector("#view-onboarding")?.classList.contains("hidden"), false);
      assert.doesNotMatch(document.querySelector("#view-data")?.textContent ?? "", /stale-navigation\.txt/);
    });
  } finally {
    dom.window.close();
  }
});
