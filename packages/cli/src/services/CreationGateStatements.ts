import {
  IRI,
  STATEMENT_CLASS_LABEL,
  STATEMENT_CLASS_UID,
  STATEMENT_SUBJECT_KEY,
  iriToVaultPath,
  refsOf,
  type InMemoryTripleStore,
  type LocatedFrontmatter,
  type StatementsAbout,
} from "@kitelev/exocortex-core";
import type { NodeFsAdapter } from "../adapters/NodeFsAdapter.js";
import { PlanningFsAdapter } from "../adapters/PlanningFsAdapter.js";
import { StderrLogger } from "../infrastructure/StderrLogger.js";

/**
 * RFC f6aa0aec (req f5b79260) — the CLI's reverse lookup for reified direction
 * links: the vault files that may be an `exo__Statement` about a given anchor.
 * The evaluator in core checks every slot of what this returns; this module
 * only decides where to look, at the cost each command can afford.
 *
 * The lookup runs only when an anchor of the chain has no direct allowed
 * direction: a project without one, a sub-project or task under a project
 * linked by a statement. Never for a chain that meets a direct link first, nor
 * in a vault without a rule asset. Candidate PATHS are found once per
 * session; frontmatter is read FRESH at every lookup (a composite command may
 * rewrite a statement between two judgements — the same reason
 * `createFsFrontmatterByRef` keeps only its name listing).
 */

/**
 * Does an `exo__Instance_class` OBJECT (as the converter emits it) name the
 * statement class ITSELF? The UID in any IRI form, or the symbolic local name
 * `…#Statement` — not a longer name ending in it (a subclass such as
 * `…#TestStatement` has its own `#`).
 */
export function isStatementClassObject(value: string): boolean {
  const symbolicTail = `#${STATEMENT_CLASS_LABEL.replace(/^[^_]+__/, "")}`;
  return value.toLowerCase().includes(STATEMENT_CLASS_UID) || value.endsWith(symbolicTail);
}

/** What a persistent cache can say about where statements live (see `CacheManager.instanceClassPaths`). */
export type StatementCacheNarrowing = () => Promise<
  { paths: string[]; unknownPaths: string[] } | null | undefined
>;

/** The frontmatter key a statement file carries; a text pre-filter (a superset). */
const STATEMENT_MENTION = new RegExp(STATEMENT_SUBJECT_KEY);

/**
 * A {@link StatementsAbout} over candidate paths found once (`loadPaths`), each
 * read fresh per lookup and kept when its subject names one of `names`. A
 * failed load is not kept: the next lookup tries again.
 */
export function statementsAboutFromPaths(
  fs: NodeFsAdapter,
  loadPaths: () => Promise<string[]>,
): StatementsAbout {
  let paths: Promise<string[]> | undefined;
  return async (names) => {
    let pending = paths;
    if (!pending) {
      const loading = loadPaths();
      pending = loading;
      paths = loading;
      loading.catch(() => {
        if (paths === loading) paths = undefined;
      });
    }
    const wanted = new Set(names.map((name) => name.trim().toLowerCase()));
    const out: LocatedFrontmatter[] = [];
    for (const path of await pending) {
      let frontmatter: Record<string, unknown>;
      try {
        frontmatter = (await fs.getFileMetadata(path)) as Record<string, unknown>;
      } catch {
        continue;
      }
      const subject = refsOf(frontmatter[STATEMENT_SUBJECT_KEY])[0];
      if (subject && wanted.has(subject.target.toLowerCase())) out.push({ path, frontmatter });
    }
    return out;
  };
}

/**
 * Statements for `create` / `create-batch`: with a valid persistent cache
 * (`narrow`), only the files it types `exo__Statement` plus the few it holds no
 * triples for; otherwise every markdown file whose text names the subject key
 * (through the adapter's read memo — `create`'s planning adapter has already
 * read the vault once for the rule candidates).
 */
export function createFsStatementsAbout(
  fs: NodeFsAdapter,
  narrow?: StatementCacheNarrowing,
): StatementsAbout {
  return statementsAboutFromPaths(fs, async () => {
    const started = performance.now();
    let found: string[] | null = null;
    if (narrow) {
      try {
        const answer = await narrow();
        if (answer && answer.unknownPaths.length <= PlanningFsAdapter.MAX_UNKNOWN_PATHS) {
          found = [...answer.paths, ...answer.unknownPaths];
        }
      } catch {
        found = null; // fail-open to the walk: never a missed statement
      }
    }
    const fromCache = found !== null;
    const scan = found ?? (await fs.getMarkdownFiles());
    const out: string[] = [];
    for (const path of scan) {
      let text: string;
      try {
        text = await fs.readFile(path);
      } catch {
        continue;
      }
      if (STATEMENT_MENTION.test(text)) out.push(path);
    }
    StderrLogger.debug("creation gate: statement candidates", {
      narrowed: fromCache,
      scanned: scan.length,
      candidates: out.length,
      ms: Math.round(performance.now() - started),
    });
    return out;
  });
}

const STATEMENT_SUBJECT_IRI = new IRI(`https://exocortex.my/ontology/exo#${STATEMENT_SUBJECT_KEY.replace(/^exo__/, "")}`);

/**
 * Statements for `apply`: the subjects its already-loaded triple store gives a
 * statement-subject triple — no extra walk of the vault.
 */
export function createTripleStoreStatementsAbout(
  store: InMemoryTripleStore,
  fs: NodeFsAdapter,
): StatementsAbout {
  return statementsAboutFromPaths(fs, async () => {
    const paths = new Set<string>();
    for (const triple of await store.match(undefined, STATEMENT_SUBJECT_IRI, undefined)) {
      const subject = String((triple.subject as { value?: unknown }).value ?? "");
      const path = iriToVaultPath(subject);
      if (path) paths.add(path);
    }
    return [...paths];
  });
}
