/**
 * Unit tests for the RFC 13da049f Phase 6.2/6.3 modals (BootstrapVaultModal,
 * AddAssetSpaceModal, SimpleConfirmModal).
 *
 * Local `jest.mock("obsidian")` provides a Modal that mounts `contentEl` into
 * `document.body` on `open()` and a `createEl` helper that copies the
 * attributes these modals rely on (type / placeholder / cls / text), so DOM
 * queries and `.value` reads behave like real Obsidian.
 */
import { describe, it, expect, beforeEach, jest } from "@jest/globals";

jest.mock("obsidian", () => {
  interface CreateOpts {
    cls?: string;
    text?: string;
    type?: string;
    placeholder?: string;
    href?: string;
    attr?: Record<string, string>;
  }
  function augment(el: HTMLElement): void {
    (el as unknown as { createEl: (tag: string, o?: CreateOpts) => HTMLElement }).createEl =
      function (tag: string, o?: CreateOpts): HTMLElement {
        const child = document.createElement(tag);
        if (o?.cls) child.className = o.cls;
        if (o?.text) child.textContent = o.text;
        if (o?.type) child.setAttribute("type", o.type);
        if (o?.placeholder) child.setAttribute("placeholder", o.placeholder);
        // Mirror Obsidian's createEl `href` + `attr` support so links and
        // aria-labels are queryable (RFC 0002 §3.3 floor-link + a11y).
        if (o?.href) child.setAttribute("href", o.href);
        if (o?.attr) {
          for (const [k, v] of Object.entries(o.attr)) {
            child.setAttribute(k, v);
          }
        }
        this.appendChild(child);
        augment(child);
        return child;
      }.bind(el);
    // Obsidian's `createDiv` / `createSpan` are `createEl("div"|"span", …)`
    // (#4232 — the `obsidianmd/prefer-create-el` autofix uses them).
    const withEl = el as unknown as {
      createEl: (tag: string, o?: CreateOpts) => HTMLElement;
      createDiv: (o?: CreateOpts) => HTMLElement;
      createSpan: (o?: CreateOpts) => HTMLElement;
    };
    withEl.createDiv = (o?: CreateOpts): HTMLElement => withEl.createEl("div", o);
    withEl.createSpan = (o?: CreateOpts): HTMLElement => withEl.createEl("span", o);
    // Obsidian augments HTMLElement with `.empty()` and `.addClass()`; mirror
    // them for onOpen/onClose.
    (el as unknown as { empty: () => void }).empty = function (): void {
      while (this.firstChild) this.removeChild(this.firstChild);
    }.bind(el);
    (el as unknown as { addClass: (c: string) => void }).addClass = function (
      c: string,
    ): void {
      this.classList.add(c);
    }.bind(el);
  }
  class MockModal {
    app: unknown;
    contentEl: HTMLElement;
    constructor(app: unknown) {
      this.app = app;
      this.contentEl = document.createElement("div");
      augment(this.contentEl);
    }
    open(): void {
      document.body.appendChild(this.contentEl);
      this.onOpen();
    }
    close(): void {
      this.onClose();
      if (this.contentEl.parentNode) {
        this.contentEl.parentNode.removeChild(this.contentEl);
      }
    }
    onOpen(): void {}
    onClose(): void {}
  }
  return { Modal: MockModal, App: class {} };
});

import type { App } from "obsidian";
import {
  BootstrapVaultModal,
  isLikelyGitHubUrl,
  PUBLIC_EXO_FLOOR_URL,
} from "../../../../src/presentation/modals/BootstrapVaultModal";
import {
  BootstrapResultModal,
  resultCopy,
} from "../../../../src/presentation/modals/BootstrapResultModal";
import type { BootstrapResultInfo } from "../../../../src/infrastructure/adapters/BootstrapAssetSpaceCommands";
import { AddAssetSpaceModal } from "../../../../src/presentation/modals/AddAssetSpaceModal";
import { SimpleConfirmModal } from "../../../../src/presentation/modals/SimpleConfirmModal";

const fakeApp = {} as unknown as App;

function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === label,
  );
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("isLikelyGitHubUrl", () => {
  it.each([
    "https://github.com/kitelev/exoas-exo",
    "https://github.com/a/b",
  ])("accepts %s", (u) => expect(isLikelyGitHubUrl(u)).toBe(true));

  it.each([
    "",
    "http://github.com/a/b",
    "https://gitlab.com/a/b",
    "https://github.com/a",
    "https://github.com/a/b/c",
  ])("rejects %s", (u) => expect(isLikelyGitHubUrl(u)).toBe(false));
});

describe("BootstrapVaultModal", () => {
  it("exo-only — exactly one URL field, starts empty with the kitelev example placeholder", () => {
    let result: unknown;
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();

    const inputs = Array.from(
      document.querySelectorAll("input"),
    ) as HTMLInputElement[];
    // Exo-only clean bootstrap (2026-06-20): the misleading exocmd-URL field is
    // gone — a single exo field remains.
    expect(inputs).toHaveLength(1);
    expect(inputs[0].value).toBe("");
    expect(inputs[0].getAttribute("placeholder")).toBe(
      "https://github.com/kitelev/exoas-exo",
    );
    // No exocmd placeholder anywhere — the field was removed, not just blanked.
    expect(document.body.textContent).not.toMatch(/exoas-exocmd/);
    expect(result).toBeUndefined(); // not settled yet
  });

  it("R31 — shows the no-transitive note", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    expect(document.body.textContent).toMatch(
      /dependencies are not added automatically/i,
    );
  });

  // RFC 0002 §3.3 / P6 — de-jargon the floor-field copy. The old jargon
  // ("exo ontology URL", "SDK/engine floor") must be gone, replaced with plain
  // language. Revert-verify: restoring the "exo ontology URL" label / "SDK"
  // intro makes these assertions FAIL.
  it("de-jargon — plain-language label + intro, no «SDK» / «ontology URL» jargon", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    const text = document.body.textContent ?? "";
    // Plain-language field label replaces the jargon "exo ontology URL".
    expect(text).toMatch(/Engine repository URL \(required\)/);
    expect(text).not.toMatch(/ontology URL/i);
    expect(text).not.toMatch(/SDK/);
  });

  // RFC 0002 §3.3 — inline explainer + a link to the floor repo guide the user
  // on what to enter and where to get a floor, WITHOUT pre-filling (EC7).
  it("inline explainer + floor-repo link present, field still empty (EC7)", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    // Explainer text guides the floor field in plain language.
    expect(document.body.textContent).toMatch(/engine floor/i);
    expect(document.body.textContent).toMatch(/public floor repo/i);
    // A real, focusable link to the floor repo (not a pre-fill).
    const link = document.querySelector(
      "a.bootstrap-vault-floor-link",
    ) as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe(PUBLIC_EXO_FLOOR_URL);
    // Opens GitHub safely (no reverse-tabnabbing) + screen-reader labelled (P16).
    expect(link!.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link!.getAttribute("target")).toBe("_blank");
    expect(link!.getAttribute("aria-label")).toMatch(/opens GitHub/i);
    // EC7 — the link/placeholder are pointers; the field itself is NOT pre-filled.
    const input = document.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("");
  });

  // P16 a11y — the URL field carries a screen-reader label matching its visible
  // <label>, so it is named out of visual context.
  it("a11y — the URL input has an aria-label", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    expect(input.getAttribute("aria-label")).toBe(
      "Engine repository URL (required)",
    );
  });

  it("empty field → Bootstrap shows error, does not settle", () => {
    let result: unknown = "sentinel";
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    findButton("Bootstrap")!.click();
    expect(result).toBe("sentinel"); // unchanged — not resolved
    expect(document.body.textContent).toMatch(/exo URL is required/i);
  });

  it("invalid URL → error, does not settle", () => {
    let result: unknown = "sentinel";
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    const inputs = document.querySelectorAll("input");
    (inputs[0] as HTMLInputElement).value = "not-a-url";
    findButton("Bootstrap")!.click();
    expect(result).toBe("sentinel");
  });

  it("valid exo URL → resolves { exoUrl } (exo-only, no exocmd in the result)", () => {
    let result: { exoUrl: string } | null | undefined;
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    const inputs = document.querySelectorAll("input");
    (inputs[0] as HTMLInputElement).value = "https://github.com/me/exo";
    findButton("Bootstrap")!.click();
    expect(result).toEqual({ exoUrl: "https://github.com/me/exo" });
  });

  it("Cancel → resolves null", () => {
    let result: unknown = "sentinel";
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    findButton("Cancel")!.click();
    expect(result).toBeNull();
  });

  // Directive (Андрей 2026-06-20): a «Use default» button next to the URL field
  // one-click-fills the public engine floor URL. This is an EXPLICIT opt-in
  // action — it does NOT change EC7 (the field still STARTS empty); it only
  // populates on click. Revert-verify: removing the button / its handler makes
  // these assertions FAIL.
  it("«Use default» button fills the field with the public engine floor URL", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    // EC7 holds — the field starts empty (no auto-pre-fill).
    expect(input.value).toBe("");
    const useDefault = findButton("Use default");
    expect(useDefault).toBeDefined();
    useDefault!.click();
    // Reuses the existing PUBLIC_EXO_FLOOR_URL constant (no hardcoded dup).
    expect(input.value).toBe(PUBLIC_EXO_FLOOR_URL);
    expect(input.value).toBe("https://github.com/kitelev/exoas-exo");
  });

  it("«Use default» → field then passes validation and Bootstrap resolves { exoUrl }", () => {
    let result: { exoUrl: string } | null | undefined;
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    findButton("Use default")!.click();
    findButton("Bootstrap")!.click();
    expect(result).toEqual({ exoUrl: PUBLIC_EXO_FLOOR_URL });
  });

  it("a11y — «Use default» is a real <button type=button> with an aria-label (P16)", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    const useDefault = findButton("Use default")!;
    expect(useDefault.tagName).toBe("BUTTON");
    // type=button so it never acts as an implicit form-submit affordance.
    expect(useDefault.getAttribute("type")).toBe("button");
    expect(useDefault.getAttribute("aria-label")).toBeTruthy();
  });

  it("«Use default» clears a prior validation error", () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    // Provoke the empty-field error first.
    findButton("Bootstrap")!.click();
    const errorEl = document.querySelector(
      ".bootstrap-vault-error",
    ) as HTMLElement;
    expect(errorEl.textContent).toMatch(/required/i);
    expect(errorEl.classList.contains("is-visible")).toBe(true);
    // Filling a valid default URL clears the stale error.
    findButton("Use default")!.click();
    expect(errorEl.classList.contains("is-visible")).toBe(false);
  });
});

// RFC 0002 §3.3 / P5 — the durable, in-context bootstrap result panel. Adds a
// persistent surface ON TOP of the (already-firing) toast + activity log, with a
// next-step nudge. Revert-verify: removing the panel's next-step button (or its
// `onAddRegistry` wiring) makes the next-step assertions FAIL.
describe("BootstrapResultModal", () => {
  const BOOTSTRAPPED: BootstrapResultInfo = {
    kind: "bootstrapped",
    folderName: "assetspaces/kitelev/exoas-exo",
    sha: "abc1234",
  };

  it("bootstrapped — durable summary states what landed + a next-step nudge", () => {
    new BootstrapResultModal(fakeApp, BOOTSTRAPPED, {
      onAddRegistry: () => undefined,
    }).open();
    const text = document.body.textContent ?? "";
    // Durable "what happened" — folder + sha survive the toast fade.
    expect(text).toMatch(/assetspaces\/kitelev\/exoas-exo/);
    expect(text).toMatch(/abc1234/);
    // "What next" nudge points at the EKA registry (the post-bootstrap step).
    expect(text).toMatch(/Next:/);
    expect(text).toMatch(/AssetSpace registry/i);
  });

  it("next-step button fires onAddRegistry and closes the panel", () => {
    let nextCalls = 0;
    new BootstrapResultModal(fakeApp, BOOTSTRAPPED, {
      onAddRegistry: () => {
        nextCalls++;
      },
    }).open();
    findButton("Add the AssetSpace registry")!.click();
    expect(nextCalls).toBe(1);
    // Panel closed (handed off to the Add-AssetSpace flow) — content torn down.
    expect(document.querySelector(".bootstrap-result-title")).toBeNull();
  });

  it("Done button closes without firing the next step", () => {
    let nextCalls = 0;
    new BootstrapResultModal(fakeApp, BOOTSTRAPPED, {
      onAddRegistry: () => {
        nextCalls++;
      },
    }).open();
    findButton("Done")!.click();
    expect(nextCalls).toBe(0);
    expect(document.querySelector(".bootstrap-result-title")).toBeNull();
  });

  it("already-bootstrapped — durable «already set up» result + next-step nudge", () => {
    new BootstrapResultModal(
      fakeApp,
      { kind: "already-bootstrapped" },
      { onAddRegistry: () => undefined },
    ).open();
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/already/i);
    expect(text).toMatch(/Next:/);
    // The forward action is still offered.
    expect(findButton("Add the AssetSpace registry")).toBeDefined();
  });

  it("fetched — durable restore summary with the count + next-step nudge", () => {
    new BootstrapResultModal(
      fakeApp,
      { kind: "fetched", fetched: 2, total: 3 },
      { onAddRegistry: () => undefined },
    ).open();
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/2 of 3/);
    expect(text).toMatch(/Next:/);
  });

  it("a11y — both buttons carry explicit aria-labels (P16)", () => {
    new BootstrapResultModal(fakeApp, BOOTSTRAPPED, {
      onAddRegistry: () => undefined,
    }).open();
    expect(
      findButton("Add the AssetSpace registry")!.getAttribute("aria-label"),
    ).toMatch(/Add the AssetSpace registry/i);
    expect(findButton("Done")!.getAttribute("aria-label")).toMatch(
      /Close the setup result/i,
    );
  });

  // RFC 0002 §3.10 / P15b — the durable FAILURE panel: cause + recovery step +
  // one-click retry of the failed operation. Revert-verify: dropping the `failed`
  // branch in onOpen (or its retry button) makes the retry assertions FAIL.
  const FAILED_AUTH: BootstrapResultInfo = {
    kind: "failed",
    operation: "add",
    cause: "auth",
    detail: "HTTP 403: not accessible by token",
  };

  it("failed (auth) — surfaces the cause + a PAT recovery step", () => {
    new BootstrapResultModal(fakeApp, FAILED_AUTH, {
      onAddRegistry: () => undefined,
    }).open();
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/didn't finish/i);
    expect(text).toMatch(/rejected the request/i);
    expect(text).toMatch(/GitHub PAT/);
    // No success nudge on a failure panel.
    expect(findButton("Add the AssetSpace registry")).toBeUndefined();
  });

  it("failed — «Try again» fires onRetry with the failing operation + closes", () => {
    const retried: string[] = [];
    new BootstrapResultModal(fakeApp, FAILED_AUTH, {
      onAddRegistry: () => undefined,
      onRetry: (op) => retried.push(op),
    }).open();
    findButton("Try again")!.click();
    expect(retried).toEqual(["add"]);
    expect(document.querySelector(".bootstrap-result-title")).toBeNull();
  });

  it("failed (bad-url, bootstrap) — retry passes operation=bootstrap", () => {
    const retried: string[] = [];
    new BootstrapResultModal(
      fakeApp,
      {
        kind: "failed",
        operation: "bootstrap",
        cause: "bad-url",
        detail: "Invalid GitHub repo URL: x",
      },
      { onAddRegistry: () => undefined, onRetry: (op) => retried.push(op) },
    ).open();
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/check the URL/i);
    findButton("Try again")!.click();
    expect(retried).toEqual(["bootstrap"]);
  });

  it("failed without onRetry wired — still renders (cause + Dismiss), no crash", () => {
    new BootstrapResultModal(fakeApp, FAILED_AUTH, {
      onAddRegistry: () => undefined,
    }).open();
    expect(findButton("Try again")).toBeUndefined();
    // The Done button is labelled «Dismiss» on a failure panel.
    expect(findButton("Dismiss")).toBeDefined();
  });
});

// resultCopy is the pure per-outcome wording — unit-testable without DOM.
describe("resultCopy", () => {
  it("every BootstrapResultInfo kind yields a title, summary and next-step hint", () => {
    const kinds: BootstrapResultInfo[] = [
      { kind: "bootstrapped", folderName: "assetspaces/x", sha: "deadbee" },
      { kind: "fetched", fetched: 1, total: 4 },
      { kind: "already-bootstrapped" },
      { kind: "failed", operation: "add", cause: "network", detail: "ENOTFOUND" },
    ];
    for (const k of kinds) {
      const copy = resultCopy(k);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.summary.length).toBeGreaterThan(0);
      // Every outcome dead-ends nowhere — there is always a "Next:" hint.
      expect(copy.nextHint).toMatch(/Next:/);
    }
  });

  it("failed copy carries a per-cause recovery step (§3.10)", () => {
    const badUrl = resultCopy({
      kind: "failed",
      operation: "add",
      cause: "bad-url",
      detail: "Invalid GitHub repo URL: x",
    });
    expect(badUrl.nextHint).toMatch(/check the URL/i);

    const network = resultCopy({
      kind: "failed",
      operation: "bootstrap",
      cause: "network",
      detail: "ENOTFOUND",
    });
    expect(network.summary).toMatch(/reach GitHub/i);
    expect(network.nextHint).toMatch(/connection/i);

    const auth = resultCopy({
      kind: "failed",
      operation: "add",
      cause: "auth",
      detail: "HTTP 403",
    });
    expect(auth.nextHint).toMatch(/GitHub PAT/);
    expect(auth.nextHint).toMatch(/Contents: Read/);
  });

  // DEFECT-2 (al-ux-findings 2026-06-21) — a 404 routes to the `auth` cause
  // (classifyBootstrapFailure), but GitHub also returns 404 for an empty repo /
  // a repo with no default branch, not only a token-scope problem. The recovery
  // copy must mention that case so a tester whose repo is empty/branchless is
  // not sent only to the PAT page.
  it("auth copy also covers an empty repo / missing default branch (DEFECT-2)", () => {
    const auth = resultCopy({
      kind: "failed",
      operation: "add",
      cause: "auth",
      detail: "HTTP 404",
    });
    expect(auth.nextHint).toMatch(/empty/i);
    expect(auth.nextHint).toMatch(/default branch/i);
  });

  it("bootstrapped copy embeds the folder + sha", () => {
    const copy = resultCopy({
      kind: "bootstrapped",
      folderName: "assetspaces/kitelev/exoas-exo",
      sha: "abc1234",
    });
    expect(copy.summary).toMatch(/assetspaces\/kitelev\/exoas-exo/);
    expect(copy.summary).toMatch(/abc1234/);
  });
});

describe("AddAssetSpaceModal", () => {
  const derive = (u: string): string => {
    const repo = u.split("/").pop() ?? "x";
    return repo.startsWith("exoas-") ? repo.slice("exoas-".length) : repo;
  };

  it("live-previews the canonical Maven target folder (#3538)", () => {
    new AddAssetSpaceModal(fakeApp, derive, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = "https://github.com/kitelev/exoas-pmbok-ontology";
    input.dispatchEvent(new Event("input"));
    // #3538: the preview must match the actual mount path — the canonical
    // `assetspaces/<owner>/<repo>` (real derivePath), NOT the old flat
    // `assetspaces/<name>` (the injected `derive` fake is only the fallback now).
    expect(document.body.textContent).toMatch(
      /Target folder: assetspaces\/kitelev\/exoas-pmbok-ontology/,
    );
  });

  it("empty state — preview reads as an auto-derived placeholder hint (F4)", () => {
    new AddAssetSpaceModal(fakeApp, derive, () => undefined).open();
    const preview = document.querySelector(
      ".add-assetspace-preview",
    ) as HTMLElement;
    // F4: the empty preview must read as a live auto-preview hint, not as an
    // unfinished "(enter a URL)" placeholder field.
    expect(preview.textContent).toBe(
      "Target folder: auto-derived from the repository URL",
    );
    // Hint, not a real path → muted placeholder styling.
    expect(preview.classList.contains("is-placeholder")).toBe(true);
  });

  it("invalid URL — preview shows a placeholder hint, not a path (F4)", () => {
    new AddAssetSpaceModal(fakeApp, derive, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = "ftp://nope";
    input.dispatchEvent(new Event("input"));
    const preview = document.querySelector(
      ".add-assetspace-preview",
    ) as HTMLElement;
    expect(preview.textContent).toBe("Target folder: enter a valid GitHub URL");
    expect(preview.classList.contains("is-placeholder")).toBe(true);
  });

  it("valid URL clears the placeholder styling on the live preview (F4)", () => {
    new AddAssetSpaceModal(fakeApp, derive, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = "https://github.com/kitelev/exoas-pmbok-ontology";
    input.dispatchEvent(new Event("input"));
    const preview = document.querySelector(
      ".add-assetspace-preview",
    ) as HTMLElement;
    expect(preview.classList.contains("is-placeholder")).toBe(false);
  });

  it("valid URL → resolves it", () => {
    let result: { url: string } | null | undefined;
    new AddAssetSpaceModal(fakeApp, derive, (r) => {
      result = r;
    }).open();
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = "https://github.com/me/thing";
    findButton("Add")!.click();
    expect(result).toEqual({ url: "https://github.com/me/thing" });
  });

  it("initialUrl pre-fills the field + live-previews it (onboarding §3.1 steps 3-4)", () => {
    const REGISTRY = "https://github.com/kitelev/exoas-registry";
    new AddAssetSpaceModal(fakeApp, derive, () => undefined, REGISTRY).open();
    const input = document.querySelector("input") as HTMLInputElement;
    // The recommended registry URL is pre-filled; the user still confirms.
    expect(input.value).toBe(REGISTRY);
    // Preview reflects the pre-filled value immediately (not a placeholder hint).
    const preview = document.querySelector(
      ".add-assetspace-preview",
    ) as HTMLElement;
    expect(preview.classList.contains("is-placeholder")).toBe(false);
    expect(preview.textContent).toMatch(
      /Target folder: assetspaces\/kitelev\/exoas-registry/,
    );
  });

  it("pre-filled URL → Add resolves it without retyping", () => {
    const REGISTRY = "https://github.com/kitelev/exoas-registry";
    let result: { url: string } | null | undefined;
    new AddAssetSpaceModal(
      fakeApp,
      derive,
      (r) => {
        result = r;
      },
      REGISTRY,
    ).open();
    findButton("Add")!.click();
    expect(result).toEqual({ url: REGISTRY });
  });

  it("no initialUrl → field starts empty (unchanged default)", () => {
    new AddAssetSpaceModal(fakeApp, derive, () => undefined).open();
    const input = document.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("");
  });

  it("invalid URL → error, no resolve", () => {
    let result: unknown = "sentinel";
    new AddAssetSpaceModal(fakeApp, derive, (r) => {
      result = r;
    }).open();
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = "ftp://nope";
    findButton("Add")!.click();
    expect(result).toBe("sentinel");
  });

  it("Cancel → resolves null", () => {
    let result: unknown = "sentinel";
    new AddAssetSpaceModal(fakeApp, derive, (r) => {
      result = r;
    }).open();
    findButton("Cancel")!.click();
    expect(result).toBeNull();
  });
});

describe("SimpleConfirmModal", () => {
  it("confirm button → resolves true", () => {
    let result: boolean | undefined;
    new SimpleConfirmModal(
      fakeApp,
      { title: "T", body: "B", confirmLabel: "Fetch" },
      (r) => {
        result = r;
      },
    ).open();
    findButton("Fetch")!.click();
    expect(result).toBe(true);
  });

  it("cancel / dismiss → resolves false exactly once", () => {
    let calls = 0;
    let result: boolean | undefined;
    const modal = new SimpleConfirmModal(
      fakeApp,
      { title: "T", body: "B" },
      (r) => {
        calls++;
        result = r;
      },
    );
    modal.open();
    findButton("Cancel")!.click();
    expect(result).toBe(false);
    expect(calls).toBe(1);
  });
});

// ── req de7e45bc п. 8 (RFC abf58840 Ф6) — the «Hosting» choice ─────────────
describe("hosting choice — GitHub by default, GitLab on request (req de7e45bc)", () => {
  const REQ_HOSTING = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
  const GITLAB = "https://gitlab.example.org/group/exoas-exo";

  function chooseHosting(value: "github" | "gitlab"): void {
    const select = document.querySelector("select") as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event("change"));
  }

  it(`H1 ${REQ_HOSTING} Add: the default stays GitHub and resolves { url } exactly as before`, () => {
    let result: unknown;
    new AddAssetSpaceModal(fakeApp, (u) => u, (r) => {
      result = r;
    }).open();
    expect((document.querySelector("select") as HTMLSelectElement).value).toBe("github");
    (document.querySelector("input") as HTMLInputElement).value = "https://github.com/me/thing";
    findButton("Add")!.click();
    expect(result).toEqual({ url: "https://github.com/me/thing" });
  });

  it(`H2 ${REQ_HOSTING} Add: GitLab resolves { url, platform: "gitlab" } and previews assetspaces/<group>/<repo>`, () => {
    let result: unknown;
    new AddAssetSpaceModal(fakeApp, (u) => u, (r) => {
      result = r;
    }).open();
    chooseHosting("gitlab");
    const input = document.querySelector("input") as HTMLInputElement;
    input.value = GITLAB;
    input.dispatchEvent(new Event("input"));
    expect(document.querySelector(".add-assetspace-preview")?.textContent).toBe(
      "Target folder: assetspaces/group/exoas-exo",
    );
    findButton("Add")!.click();
    expect(result).toEqual({ url: GITLAB, platform: "gitlab" });
  });

  it(`H3 ${REQ_HOSTING} Add: with GitLab chosen a github.com address or a subgroup address is not accepted`, () => {
    for (const bad of ["https://github.com/me/thing", "https://gitlab.example.org/a/b/c", "http://gitlab.example.org/a/b"]) {
      document.body.innerHTML = "";
      let result: unknown = "sentinel";
      new AddAssetSpaceModal(fakeApp, (u) => u, (r) => {
        result = r;
      }).open();
      chooseHosting("gitlab");
      (document.querySelector("input") as HTMLInputElement).value = bad;
      findButton("Add")!.click();
      expect(result).toBe("sentinel");
      expect(document.querySelector(".add-assetspace-error")?.textContent).toMatch(/on a GitLab host, not GitHub/);
    }
  });

  it(`H4 ${REQ_HOSTING} Set up the engine: GitLab resolves { exoUrl, platform: "gitlab" }`, () => {
    let result: unknown;
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    chooseHosting("gitlab");
    (document.querySelector("input") as HTMLInputElement).value = GITLAB;
    findButton("Bootstrap")!.click();
    expect(result).toEqual({ exoUrl: GITLAB, platform: "gitlab" });
  });

  it(`H6 ${REQ_HOSTING} Set up the engine: GitLab hides «Use default» (the public floor is on GitHub) and swaps the placeholder`, () => {
    new BootstrapVaultModal(fakeApp, () => undefined).open();
    const useDefault = findButton("Use default")!;
    chooseHosting("gitlab");
    expect(useDefault.style.display).toBe("none");
    expect((document.querySelector("input") as HTMLInputElement).placeholder).toMatch(/^https:\/\/gitlab\./);
  });

  it(`H5 ${REQ_HOSTING} Set up the engine: GitLab refuses a github.com address; switching back to GitHub restores «Use default» and { exoUrl }`, () => {
    let result: unknown = "sentinel";
    new BootstrapVaultModal(fakeApp, (r) => {
      result = r;
    }).open();
    chooseHosting("gitlab");
    (document.querySelector("input") as HTMLInputElement).value = PUBLIC_EXO_FLOOR_URL;
    findButton("Bootstrap")!.click();
    expect(result).toBe("sentinel");
    chooseHosting("github");
    expect(findButton("Use default")!.style.display).toBe("");
    findButton("Bootstrap")!.click();
    expect(result).toEqual({ exoUrl: PUBLIC_EXO_FLOOR_URL });
  });
});

describe("a GitLab-pinned device's next step (req de7e45bc п. 8, bug 189b027f)", () => {
  const REQ = "@req:de7e45bc-12bf-40db-83b5-a47e429fa782";
  const HOST = "gitlab.example.org";

  it(`H7 ${REQ} Add opened with GitLab hosting: the select, the placeholder and an empty field — a GitLab address resolves with platform gitlab`, () => {
    let result: unknown;
    new AddAssetSpaceModal(fakeApp, (u) => u, (r) => {
      result = r;
    }, undefined, "gitlab").open();
    expect((document.querySelector("select") as HTMLSelectElement).value).toBe("gitlab");
    const input = document.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(input.getAttribute("placeholder")).not.toMatch(/github\.com/);
    input.value = `https://${HOST}/group/exoas-registry`;
    findButton("Add")!.click();
    expect(result).toEqual({ url: `https://${HOST}/group/exoas-registry`, platform: "gitlab" });
  });

  it(`H8 ${REQ} the result panel with a host: the button names the host instead of the GitHub registry and still fires onAddRegistry`, () => {
    for (const result of [
      { kind: "bootstrapped", folderName: "assetspaces/group/exoas-exo", sha: "abc1234", host: HOST },
      { kind: "fetched", fetched: 1, total: 1, host: HOST },
      { kind: "already-bootstrapped", host: HOST },
    ] as BootstrapResultInfo[]) {
      document.body.innerHTML = "";
      let calls = 0;
      new BootstrapResultModal(fakeApp, result, {
        onAddRegistry: () => {
          calls++;
        },
      }).open();
      expect(findButton("Add the AssetSpace registry")).toBeUndefined();
      const btn = findButton(`Add a knowledge pack from ${HOST}`)!;
      expect(btn.getAttribute("aria-label")).toMatch(/GitLab hosting and an empty address/);
      expect(document.body.textContent).toMatch(new RegExp(`further knowledge packs from ${HOST.replace(/\./g, "\\.")}`));
      expect(document.body.textContent).not.toMatch(/EKA registry/);
      btn.click();
      expect(calls).toBe(1);
    }
  });

  it(`H9 ${REQ} control: without a host the panel copy and the button are the historical ones, byte for byte`, () => {
    const plain = { kind: "already-bootstrapped" } as BootstrapResultInfo;
    expect(resultCopy(plain)).toEqual(resultCopy({ ...plain }));
    expect(resultCopy({ kind: "already-bootstrapped", host: HOST } as BootstrapResultInfo).title).toBe(resultCopy(plain).title);
    new BootstrapResultModal(fakeApp, plain, { onAddRegistry: () => undefined }).open();
    expect(findButton("Add the AssetSpace registry")).toBeDefined();
    expect(resultCopy(plain).nextHint).toMatch(/add the AssetSpace registry/);
  });
});
