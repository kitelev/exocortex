import { Modal, type App } from "obsidian";

/**
 * Report of «Diagnose sync network (fetch)» (req 8b57d8f5): one line per step,
 * a Copy button (the report goes to a chat from a phone) and Done. The lines are
 * already token-masked by the diagnostics.
 */
export class SyncNetworkDiagnosticsModal extends Modal {
  constructor(
    app: App,
    private readonly lines: string[],
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Sync network diagnostics" });
    const list = contentEl.createDiv({ cls: "exocortex-activity-log-list" });
    for (const line of this.lines) {
      list.createDiv({ text: line });
    }
    const footer = contentEl.createDiv({ cls: "modal-button-container" });
    const copyBtn = footer.createEl("button", { cls: "mod-cta", text: "Copy" });
    copyBtn.addEventListener("click", () => {
      void navigator.clipboard?.writeText(this.lines.join("\n")).catch(() => undefined);
    });
    const doneBtn = footer.createEl("button", { text: "Done" });
    doneBtn.addEventListener("click", () => {
      this.close();
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
