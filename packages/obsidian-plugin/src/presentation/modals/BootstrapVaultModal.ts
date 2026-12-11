import { App, Modal } from "obsidian";
import { GITHUB_HOST } from "@kitelev/exocortex-core";

export interface BootstrapVaultUrls {
  exoUrl: string;
  /**
   * req de7e45bc п. 8 — present only when the user chose GitLab; absent ⇒
   * GitHub (the historical result, byte for byte).
   */
  platform?: "gitlab";
}

/** Hosting of a knowledge-pack address (req de7e45bc п. 8, RFC abf58840 Ф6). */
export type HostingChoice = "github" | "gitlab";

/** Placeholder of a GitLab address — an example shape only, never a default. */
export const GITLAB_URL_PLACEHOLDER = "https://gitlab.example.org/<group>/exoas-exo";

/**
 * A «Hosting» select — GitHub (the default) or GitLab (req de7e45bc п. 8). Pure
 * DOM, identical on desktop and mobile; `onChange` gets the new choice.
 */
export function createHostingSelect(
  parent: HTMLElement,
  id: string,
  onChange: (choice: HostingChoice) => void,
  /** The choice shown first (bug 189b027f: a GitLab-pinned device opens on GitLab). Default GitHub. */
  initial: HostingChoice = "github",
): HTMLSelectElement {
  const wrap = parent.createDiv({ cls: "bootstrap-hosting-field" });
  const labelEl = wrap.createEl("label", { text: "Hosting" });
  labelEl.setAttribute("for", id);
  const select = wrap.createEl("select", {
    cls: "dropdown bootstrap-hosting-select",
    attr: { id, "aria-label": "Hosting of the repository" },
  });
  const github = select.createEl("option", { text: "GitHub" });
  github.value = "github";
  const gitlab = select.createEl("option", { text: "GitLab" });
  gitlab.value = "gitlab";
  select.value = initial;
  select.addEventListener("change", () => {
    onChange(select.value === "gitlab" ? "gitlab" : "github");
  });
  return select;
}

/**
 * Light shape check of a GitLab address: `https://<host>/<group>/<repo>`, the
 * host not github.com. Authoritative validation (the core parser, the device
 * pin, the token) runs downstream, before any request.
 */
export function isLikelyGitLabUrl(url: string): boolean {
  const m = /^https:\/\/([A-Za-z0-9.-]+)(?::\d{1,5})?\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.exec(url);
  if (m === null) return false;
  const host = m[1].toLowerCase().replace(/\.$/, "");
  return host !== GITHUB_HOST && !host.endsWith(`.${GITHUB_HOST}`);
}

/**
 * The public exo *engine floor* repository, surfaced as the field's placeholder
 * example AND linked from the inline explainer (RFC 0002 §3.3 — "a link to the
 * floor repo"). Single source so the placeholder and the link never drift.
 *
 * EC7 note: this is a LINK + a greyed-out placeholder example, NOT an
 * *auto*-pre-fill. The field starts empty (the `kitelev/exoas-*` repos
 * materialise a specific ontology and are not auto-filled as a generic default
 * — see EC7 below); the link only lets a user *view / fork* the public floor
 * before they decide what to enter.
 *
 * This same URL is ALSO the value the explicit «Use default» button writes into
 * the field on click (directive 2026-06-20). That is an opt-in user action, so
 * it does not violate EC7's no-*auto*-prefill rule — the field still starts
 * empty; the user chooses to populate it.
 */
export const PUBLIC_EXO_FLOOR_URL = "https://github.com/kitelev/exoas-exo";

/**
 * BootstrapVaultModal — input gate for the `Exocortex: Bootstrap vault` palette
 * command (RFC 13da049f Phase 6.2).
 *
 * Collects ONLY the exo TS-floor AssetSpace URL (required) needed to cold-start
 * an empty vault. A clean bootstrap is **exo-only** — exo is the SDK/engine
 * floor and is all that is needed for a minimal clean start (decision
 * 2026-06-20, project Exocortex Alpha Launch). The exocmd UI-command library is
 * NOT part of the initial bootstrap: it (and any other AssetSpace) is added
 * afterwards, either explicitly via «Add AssetSpace by URL» or transitively
 * when a profile is applied (effective set / dependsOn DAG). The previous
 * second «exocmd URL» field was misleading (it implied exocmd was required for
 * a clean start) and has been removed.
 *
 * ## UX decisions
 *
 * - **EC7 — the field starts EMPTY.** The `kitelev/exoas-*` repos are NOT
 *   pre-filled (they materialise Andrey's own ontology and do not work as a
 *   generic floor for other users). It appears only as a greyed-out
 *   placeholder example.
 * - **R31 — no transitive auto-add.** A note tells the user they must add any
 *   further required AssetSpaces manually; dependencies are not resolved
 *   automatically.
 *
 * Resolves `{ exoUrl }` when the user clicks «Bootstrap» with a plausible exo
 * URL. Esc / Cancel / any close path resolves `null`. The promise resolves
 * exactly once.
 *
 * Authoritative URL validation (allowlist, traversal) happens downstream in
 * `BootstrapAssetSpaceCommands` / `GitHubRestClient.validateRepoURL`; this modal
 * only does a light non-empty + `https://github.com/` shape check so the user
 * gets immediate feedback before a pull is attempted.
 */
export class BootstrapVaultModal extends Modal {
  private resolved = false;
  private readonly resolveFn: (urls: BootstrapVaultUrls | null) => void;
  private exoInput: HTMLInputElement | null = null;
  private errorEl: HTMLElement | null = null;
  private hosting: HostingChoice = "github";
  private useDefaultBtn: HTMLButtonElement | null = null;

  constructor(app: App, resolve: (urls: BootstrapVaultUrls | null) => void) {
    super(app);
    this.resolveFn = resolve;
  }

  private settle(value: BootstrapVaultUrls | null): void {
    if (this.resolved) return;
    this.resolved = true;
    this.resolveFn(value);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("bootstrap-vault");
    contentEl.createEl("h2", {
      cls: "bootstrap-vault-title",
      text: "Set up the engine",
    });
    // De-jargoned intro (RFC 0002 §3.3 / P6): plain language; drops the
    // "SDK/engine floor" framing the old copy led with. The only term-of-art
    // kept is the literal «Add AssetSpace by URL» command name (a pointer to a
    // real command the user can run next), not an unexplained concept.
    contentEl.createEl("p", {
      text:
        "Get this empty vault running by pulling the engine — the minimal " +
        "foundation an Exocortex vault needs — from a GitHub repository or a " +
        "GitLab project (choose the hosting below). That " +
        "is all a clean start needs; you can add more content afterwards from " +
        "«Add AssetSpace by URL» or by applying a profile.",
    });

    // req de7e45bc п. 8 — the hosting of the engine repository. GitLab hides
    // «Use default» (the public floor is on GitHub) and swaps the placeholder.
    createHostingSelect(contentEl, "bootstrap-vault-hosting", (choice) => {
      this.hosting = choice;
      if (this.exoInput !== null) {
        this.exoInput.placeholder = choice === "gitlab" ? GITLAB_URL_PLACEHOLDER : PUBLIC_EXO_FLOOR_URL;
      }
      if (this.useDefaultBtn !== null) this.useDefaultBtn.style.display = choice === "gitlab" ? "none" : "";
      this.clearError();
    });

    // Plain-language field label (was "exo ontology URL (required)" — jargon).
    this.exoInput = this.createUrlField(
      contentEl,
      "Engine repository URL (required)",
      PUBLIC_EXO_FLOOR_URL,
    );

    // Inline explainer + link to the floor repo (RFC 0002 §3.3): tells the user
    // what the field wants and where to get a floor repo, without pre-filling it
    // (EC7). The link is a native <a> with an explicit aria-label that states it
    // leaves Obsidian (P16 a11y), and target=_blank paired with
    // rel="noopener noreferrer" (no reverse-tabnabbing).
    const explainer = contentEl.createEl("p", {
      cls: "bootstrap-vault-explainer",
    });
    explainer.createSpan({
      text:
        "This is the engine floor — use the public floor repo, or your own " +
        "fork. ",
    });
    explainer.createEl("a", {
      cls: "bootstrap-vault-floor-link",
      text: "View the public floor repo on GitHub",
      href: PUBLIC_EXO_FLOOR_URL,
      attr: {
        target: "_blank",
        rel: "noopener noreferrer",
        "aria-label":
          "View the public floor repository (opens GitHub in your browser)",
      },
    });

    contentEl.createEl("p", {
      cls: "bootstrap-vault-note",
      text:
        "The example URL above is a placeholder only — enter the repository " +
        "you want to use. Add any further AssetSpaces afterwards via " +
        "«Add AssetSpace by URL»; dependencies are not added automatically.",
    });

    this.errorEl = contentEl.createEl("p", {
      cls: "bootstrap-vault-error mod-warning bootstrap-modal-error",
      text: "",
    });

    const actions = contentEl.createDiv({
      cls: "modal-button-container bootstrap-vault-actions",
    });
    const cancelBtn = actions.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => {
      this.settle(null);
      this.close();
    });
    const bootstrapBtn = actions.createEl("button", {
      cls: "mod-cta",
      text: "Bootstrap",
    });
    bootstrapBtn.setAttribute("aria-label", "Bootstrap the vault with this engine repository");
    bootstrapBtn.addEventListener("click", () => this.submit());

    // Managed focus (RFC 0002 §3.11 / P16) — land keyboard focus on the
    // engine-URL field so a keyboard / screen-reader user starts at the input,
    // not the dialog container. Focus-trap + Esc-close are provided by
    // Obsidian's Modal base. Guarded — jsdom / headless contexts may lack focus.
    try {
      this.exoInput?.focus();
    } catch {
      /* focus is best-effort */
    }
  }

  private createUrlField(
    parent: HTMLElement,
    label: string,
    placeholder: string,
  ): HTMLInputElement {
    const wrap = parent.createDiv({ cls: "bootstrap-vault-field" });
    // a11y (P16, §3.11): wire the visible <label> to the <input> via for/id so
    // assistive tech reads the field name when focus lands on it.
    const fieldId = "bootstrap-vault-exo-url";
    const labelEl = wrap.createEl("label", { text: label });
    labelEl.setAttribute("for", fieldId);
    // The input and its inline «Use default» button share a row so the
    // affordance sits next to the field (the label stays on its own line above).
    const inputRow = wrap.createDiv({
      cls: "bootstrap-vault-input-row",
    });
    const input = inputRow.createEl("input", {
      type: "text",
      placeholder,
      cls: "bootstrap-vault-input bootstrap-modal-input",
      // Screen-reader label mirrors the visible <label> so the field is named
      // even out of visual context (P16 a11y); id pairs with the label's for.
      attr: { id: fieldId, "aria-label": label },
    });
    // «Use default» — one-click fill of the public engine floor URL (directive
    // Андрей 2026-06-20). EC7 is preserved: the field still STARTS empty (no
    // auto-pre-fill); this is an explicit, opt-in user action that populates it.
    // Reuses PUBLIC_EXO_FLOOR_URL (single source — no hardcoded dup). Pure DOM,
    // so it works identically on desktop and mobile (no Platform gating).
    const useDefaultBtn = inputRow.createEl("button", {
      cls: "bootstrap-vault-use-default",
      text: "Use default",
      // type=button so it never acts as an implicit form-submit affordance;
      // aria-label names the action out of visual context (P16 a11y).
      attr: {
        type: "button",
        "aria-label": "Use the default public engine floor URL",
      },
    });
    this.useDefaultBtn = useDefaultBtn;
    useDefaultBtn.addEventListener("click", () => {
      input.value = PUBLIC_EXO_FLOOR_URL;
      // A valid URL is now present — clear any stale validation error.
      this.clearError();
      try {
        input.focus();
      } catch {
        /* focus is best-effort */
      }
    });
    return input;
  }

  private submit(): void {
    const exoUrl = (this.exoInput?.value ?? "").trim();
    const problem =
      this.hosting === "gitlab" ? firstGitLabUrlProblem(exoUrl) : firstUrlProblem(exoUrl);
    if (problem !== null) {
      this.showError(problem);
      return;
    }
    this.settle(this.hosting === "gitlab" ? { exoUrl, platform: "gitlab" } : { exoUrl });
    this.close();
  }

  private showError(message: string): void {
    if (this.errorEl === null) return;
    this.errorEl.textContent = message;
    this.errorEl.classList.add("is-visible");
  }

  private clearError(): void {
    if (this.errorEl === null) return;
    this.errorEl.textContent = "";
    this.errorEl.classList.remove("is-visible");
  }

  override onClose(): void {
    // Dismissed without explicit Bootstrap → treat as cancel.
    this.settle(null);
    this.contentEl.empty();
  }
}

/**
 * Light shape check for the bootstrap URL. Returns a human-readable problem
 * string, or null when the input looks plausible. Authoritative validation is
 * downstream.
 *
 * Exo-only (decision 2026-06-20): a clean bootstrap requires only the exo URL.
 * The exocmd library — and any other AssetSpace — is added later via «Add
 * AssetSpace by URL» or transitively via a profile, so this modal no longer
 * collects an exocmd URL.
 */
export function firstUrlProblem(exoUrl: string): string | null {
  if (exoUrl.length === 0) {
    return "The exo URL is required.";
  }
  if (!isLikelyGitHubUrl(exoUrl)) {
    return "exo URL must look like https://github.com/<owner>/<repo>.";
  }
  return null;
}

/** {@link firstUrlProblem} for a GitLab engine address (req de7e45bc п. 8). */
export function firstGitLabUrlProblem(exoUrl: string): string | null {
  if (exoUrl.length === 0) {
    return "The exo URL is required.";
  }
  if (!isLikelyGitLabUrl(exoUrl)) {
    return "A GitLab exo URL must look like https://<host>/<group>/<repo> on a GitLab host, not GitHub.";
  }
  return null;
}

export function isLikelyGitHubUrl(url: string): boolean {
  return /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/.test(url);
}
