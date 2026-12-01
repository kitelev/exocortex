/**
 * Obsidian's DOM extensions that `eslint --fix` emits.
 *
 * `obsidianmd/prefer-instanceof` and `obsidianmd/prefer-create-el` are warnings,
 * but `--fix` applies warnings too and `lint-staged` runs `--fix` on every
 * commit: `x instanceof HTMLElement` becomes `x.instanceOf(HTMLElement)` and
 * `document.createElement("span")` becomes the global `createSpan()`. Obsidian
 * defines both at startup; jsdom knows neither, so a suite went red on a commit
 * that only touched a comment (ems__Bug 6159ff1e).
 *
 * This lives in `setupFilesAfterEnv` rather than only in `__mocks__/obsidian.ts`
 * because a suite with its own `jest.mock("obsidian", factory)` never loads that
 * mock. The mock imports this file, so Playwright CT gets the same helpers.
 *
 * Every definition is guarded: suites that declare `@jest-environment node` have
 * no DOM, and `jest-environment-obsidian` brings its own.
 */

interface DomElementInfo {
  cls?: string | string[];
  text?: string;
  attr?: Record<string, string | number | boolean | null>;
}

function detached(tag: string, info?: DomElementInfo | string): HTMLElement {
  const el = document.createElement(tag);
  const options: DomElementInfo = typeof info === "string" ? { cls: info } : (info ?? {});
  if (options.cls) {
    el.className = Array.isArray(options.cls) ? options.cls.join(" ") : options.cls;
  }
  if (options.text !== undefined) el.textContent = options.text;
  for (const [key, value] of Object.entries(options.attr ?? {})) {
    if (value !== null) el.setAttribute(key, String(value));
  }
  return el;
}

if (typeof document !== "undefined") {
  const scope = globalThis as unknown as Record<string, unknown>;
  // Obsidian's GLOBAL helpers return a new DETACHED element; the prototype
  // methods of the same name append to `this` and live in `__mocks__/obsidian.ts`.
  scope["createEl"] ??= detached;
  scope["createDiv"] ??= (info?: DomElementInfo | string) => detached("div", info);
  scope["createSpan"] ??= (info?: DomElementInfo | string) => detached("span", info);

  const nodeProto = Node.prototype as unknown as Record<string, unknown>;
  nodeProto["instanceOf"] ??= function (
    this: Node,
    type: new (...args: never[]) => unknown,
  ): boolean {
    return this instanceof type;
  };
}
