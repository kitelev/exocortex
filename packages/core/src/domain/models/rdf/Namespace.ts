import { IRI } from "./IRI";

export class Namespace {
  private readonly _prefix: string;
  private readonly _iri: IRI;

  constructor(prefix: string, iri: string) {
    if (prefix.trim().length === 0) {
      throw new Error("Namespace prefix cannot be empty");
    }

    this._prefix = prefix;
    this._iri = new IRI(iri);
  }

  get prefix(): string {
    return this._prefix;
  }

  get iri(): IRI {
    return this._iri;
  }

  term(localName: string): IRI {
    return new IRI(`${this._iri.value}${localName}`);
  }

  expand(prefixedName: string): IRI | null {
    const parts = prefixedName.split(":");
    if (parts.length !== 2) {
      return null;
    }

    const [prefix, localName] = parts;
    if (prefix !== this._prefix) {
      return null;
    }

    return this.term(localName);
  }

  static readonly RDF = new Namespace(
    "rdf",
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
  );

  static readonly RDFS = new Namespace(
    "rdfs",
    "http://www.w3.org/2000/01/rdf-schema#"
  );

  static readonly OWL = new Namespace("owl", "http://www.w3.org/2002/07/owl#");

  static readonly XSD = new Namespace(
    "xsd",
    "http://www.w3.org/2001/XMLSchema#"
  );

  static readonly SHACL = new Namespace("sh", "http://www.w3.org/ns/shacl#");

  /**
   * W3C SKOS — the mapping properties (`skos__exactMatch` and its four siblings)
   * of the author-comparison desk carry this address by founder decision
   * (RFC 14217015 decision 6), req `e750782f-907b-4573-99ce-f9a5e3150418`.
   */
  static readonly SKOS = new Namespace(
    "skos",
    "http://www.w3.org/2004/02/skos/core#"
  );

  static readonly EXO = new Namespace("exo", "https://exocortex.my/ontology/exo#");

  static readonly EMS = new Namespace("ems", "https://exocortex.my/ontology/ems#");

  static readonly EXOCMD = new Namespace("exocmd", "https://exocortex.my/ontology/exocmd#");

  static readonly IMS = new Namespace("ims", "https://exocortex.my/ontology/ims#");

  static readonly ZTLK = new Namespace("ztlk", "https://exocortex.my/ontology/ztlk#");

  static readonly PTMS = new Namespace("ptms", "https://exocortex.my/ontology/ptms#");

  static readonly LIT = new Namespace("lit", "https://exocortex.my/ontology/lit#");

  static readonly INBOX = new Namespace("inbox", "https://exocortex.my/ontology/inbox#");

  static readonly PMBOK = new Namespace("pmbok", "https://exocortex.my/ontology/pmbok#");

  /**
   * Base IRI used to derive ad-hoc namespaces for property prefixes that are
   * not in the static whitelist (e.g. `aiKnow__`, `aiTask__`, `inbox__`-derived).
   *
   * Mirrors the standard Exocortex convention `https://exocortex.my/ontology/<prefix>#`,
   * so a frontmatter key `aiKnow__Memory_aboutConcept` resolves to
   * `<https://exocortex.my/ontology/aiKnow#Memory_aboutConcept>` without
   * requiring a code change every time the user introduces a new namespace.
   */
  static readonly EXOCORTEX_ONTOLOGY_BASE = "https://exocortex.my/ontology/";

  /**
   * Static whitelist of well-known prefixes. Lookup tries this first to keep
   * the canonical {@link Namespace} singletons (so reference equality and
   * prefix display remain stable), falling back to a derived namespace for
   * any other lowercase-leading prefix.
   *
   * The list has two groups:
   *
   * 1. **Exocortex namespaces** — resolve to `EXOCORTEX_ONTOLOGY_BASE` anyway;
   *    listed so that the canonical singleton (not a fresh equal-valued object)
   *    is returned.
   * 2. **External W3C vocabularies** (`rdf`, `rdfs`, `owl`, `xsd`, `sh`, `skos`) — these
   *    MUST be listed, because their canonical IRIs are NOT derivable from
   *    `EXOCORTEX_ONTOLOGY_BASE`. Without them a vault asset labelled
   *    `rdfs__subClassOf` would emit `https://exocortex.my/ontology/rdfs#subClassOf`,
   *    while {@link RDFVocabularyMapper} already emits the very same term as a
   *    PREDICATE under `http://www.w3.org/2000/01/rdf-schema#subClassOf` — so the
   *    asset DEFINING a term and the usages OF that term would sit under two
   *    different IRIs and never join. See req `aceaa2cc-15b6-4e1c-bf63-72c7c209de51`.
   */
  private static readonly KNOWN_NAMESPACES: ReadonlyArray<Namespace> = [
    Namespace.EXO,
    Namespace.EMS,
    Namespace.EXOCMD,
    Namespace.IMS,
    Namespace.ZTLK,
    Namespace.PTMS,
    Namespace.LIT,
    Namespace.INBOX,
    Namespace.PMBOK,
    // External W3C vocabularies — canonical IRIs, not exocortex.my-derivable.
    Namespace.RDF,
    Namespace.RDFS,
    Namespace.OWL,
    Namespace.XSD,
    Namespace.SHACL,
    // req e750782f — supersedes the aceaa2cc non-goal for skos only (dc/foaf stay out).
    Namespace.SKOS,
  ];

  /**
   * The registered W3C SCHEMA vocabularies — RDF, RDFS, OWL, XSD and SHACL. Their
   * terms describe the graph's own structure (`rdfs:Class`, `owl:Thing`,
   * `xsd:string`, `sh:NodeShape`); none of them is a DOMAIN class a user files
   * notes under, so a consumer that turns a range or an ancestor IRI into a CLASS
   * filter must drop them (`OntologySchemaService.toClassName`,
   * `ReferencePropertyField.extractClassFromRange` — issue #4353 axes A35/A44).
   *
   * ⛔ req e750782f-907b-4573-99ce-f9a5e3150418: SKOS is registered but is NOT a
   * schema vocabulary — `skos:Concept` is a domain class with instances (the
   * author-comparison desk ranges its mapping properties over it). Before skos
   * was registered those consumers filtered "every non-exocortex base", which
   * reads the same as this list only while the W3C group is exactly these five;
   * this constant names the five so a registered DOMAIN vocabulary is not
   * dropped by accident.
   */
  private static readonly SCHEMA_VOCABULARIES: ReadonlyArray<Namespace> = [
    Namespace.RDF,
    Namespace.RDFS,
    Namespace.OWL,
    Namespace.XSD,
    Namespace.SHACL,
  ];

  /** Is `ns` one of the W3C schema vocabularies ({@link SCHEMA_VOCABULARIES})? */
  static isSchemaVocabulary(ns: Namespace): boolean {
    return Namespace.SCHEMA_VOCABULARIES.some((v) => v.iri.value === ns.iri.value);
  }

  /**
   * The ONE definition of a namespace-prefix shape: a lowercase letter, then
   * alphanumerics, optionally continued by hyphen-separated alphanumeric runs
   * (`ems`, `aiKnow`, `ecorp-corpbot`, `device-work-macbook`). A hyphen may sit
   * only BETWEEN runs — never first, last or doubled — which is exactly where
   * SPARQL's `PN_PREFIX` production allows it, so every prefix accepted here is
   * also a legal `PREFIX p: <…>` name and a legal IRI path segment.
   *
   * ⛔ Issue #4350: this used to be `[a-z][a-zA-Z0-9]*`. A hyphenated prefix
   * then failed {@link fromPropertyKey}, and `NoteToRDFConverter` drops every
   * frontmatter key that does not parse — so `device-work-macbook__Exercise_chapter`
   * emitted NO triple at all, silently, while `devicework__Exercise_chapter` did.
   *
   * It is a source string, not a RegExp, so {@link fromPropertyKey} can embed it
   * in its key pattern: the key grammar and the prefix grammar are one rule.
   * CLI modules that cannot import this class (their suites mock the core
   * module) keep a literal copy — each copy names this constant, and
   * `packages/cli/tests/unit/utils/namespace-prefix-parity-4350.test.ts` holds
   * them to it.
   */
  static readonly PREFIX_PATTERN_SOURCE = "[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*";

  private static readonly PREFIX_RE = new RegExp(
    `^${Namespace.PREFIX_PATTERN_SOURCE}$`,
  );

  private static readonly PROPERTY_KEY_RE = new RegExp(
    `^(${Namespace.PREFIX_PATTERN_SOURCE})__(.+)$`,
  );

  /** Does `prefix` have the shape of a namespace prefix ({@link PREFIX_PATTERN_SOURCE})? */
  static isValidPrefix(prefix: string): boolean {
    return Namespace.PREFIX_RE.test(prefix);
  }

  /**
   * Resolve a prefix string to a {@link Namespace}, returning the canonical
   * static singleton when the prefix is well-known, otherwise constructing an
   * ad-hoc namespace under {@link EXOCORTEX_ONTOLOGY_BASE}. Returns null for
   * invalid prefix shape ({@link PREFIX_PATTERN_SOURCE}).
   */
  static forPrefix(prefix: string): Namespace | null {
    if (!Namespace.isValidPrefix(prefix)) {
      return null;
    }
    const known = Namespace.KNOWN_NAMESPACES.find((n) => n.prefix === prefix);
    if (known) return known;
    return new Namespace(prefix, `${Namespace.EXOCORTEX_ONTOLOGY_BASE}${prefix}#`);
  }

  /**
   * Parse a frontmatter property key of the form `<prefix>__<localName>` into
   * a Namespace + local-name pair. Auto-extends to ad-hoc namespaces for
   * any well-formed lowercase-prefixed key, removing the historical hardcoded
   * whitelist constraint that swallowed `aiKnow__`, `aiTask__`, etc.
   */
  static fromPropertyKey(
    key: string,
  ): { namespace: Namespace; localName: string } | null {
    const match = Namespace.PROPERTY_KEY_RE.exec(key);
    if (!match) return null;
    const namespace = Namespace.forPrefix(match[1]);
    if (!namespace) return null;
    return { namespace, localName: match[2] };
  }

  /**
   * INVERSE of {@link fromPropertyKey} + {@link Namespace.term}: recover the
   * namespace + local name from a term IRI.
   *
   * Resolution order mirrors {@link forPrefix} exactly — the whitelist first
   * (so an external W3C IRI such as `http://www.w3.org/2000/01/rdf-schema#subClassOf`
   * resolves to {@link RDFS}), then the ad-hoc `EXOCORTEX_ONTOLOGY_BASE` convention
   * (so `https://exocortex.my/ontology/aiKnow#Memory` still resolves).
   *
   * ⛔ Both directions MUST be derived from the SAME `KNOWN_NAMESPACES` array.
   * A second literal list of bases is how the two drift apart: registering a
   * vocabulary forward-only makes the emitter produce IRIs its own inverse
   * cannot read, which silently breaks every consumer that maps a term IRI back
   * to a frontmatter key (reified-predicate de-reification, wikilink naming).
   * See req `aceaa2cc-15b6-4e1c-bf63-72c7c209de51`.
   *
   * Returns `null` when the IRI belongs to no known/derivable namespace, or when
   * the local name is empty or itself contains `#`/`/` (not a clean `ns#Local`
   * term — a path-form `obsidian://…/<uid>.md` ref lands here).
   *
   * ⛤ The `/`-rejection DELIBERATELY NARROWS one of the two call sites this
   * replaced. `iriToObsidianName`'s hand-rolled regex ended in `([^#]+)$`, which
   * permitted a slash (`…/ontology/exo#Asset/Sub` → `exo__Asset/Sub`); the
   * plugin's `symbolicIriToPropertyKey` rejected it. Unifying them adopts the
   * STRICTER of the two prior semantics on purpose: a slash-bearing local name is
   * not a `prefix__LocalName` frontmatter key, and treating it as one produced a
   * property key no reader could resolve. `Namespace.term()` can still MINT such
   * an IRI (the IRI ctor rejects spaces, not slashes), so the narrowing is
   * reachable by construction — but a sweep of all three vaults found 40 distinct
   * slash-bearing ontology-base values and ZERO that the old regex resolved (each
   * is an `exo__Ontology_url` literal ending in `#`, e.g. `…/ems/docs#`).
   */
  static fromTermIRI(
    iri: string,
  ): { namespace: Namespace; localName: string } | null {
    if (typeof iri !== "string" || iri.length === 0) return null;

    const cleanLocal = (localName: string): string | null =>
      Namespace.isCleanLocalName(localName) ? localName : null;

    // 1. Registered namespaces (both exocortex.my and external W3C vocabularies).
    for (const ns of Namespace.KNOWN_NAMESPACES) {
      const base = ns.iri.value;
      if (iri.startsWith(base)) {
        const localName = cleanLocal(iri.slice(base.length));
        if (localName === null) return null;
        return { namespace: ns, localName };
      }
    }

    // 2. Ad-hoc `EXOCORTEX_ONTOLOGY_BASE<prefix>#<LocalName>` convention.
    if (!iri.startsWith(Namespace.EXOCORTEX_ONTOLOGY_BASE)) return null;
    const rest = iri.slice(Namespace.EXOCORTEX_ONTOLOGY_BASE.length);
    const hash = rest.indexOf("#");
    if (hash <= 0) return null;
    const prefix = rest.slice(0, hash);
    if (!Namespace.isValidPrefix(prefix)) return null;
    const localName = cleanLocal(rest.slice(hash + 1));
    if (localName === null) return null;
    const namespace = Namespace.forPrefix(prefix);
    if (!namespace) return null;
    return { namespace, localName };
  }

  /**
   * Is this the local-name half of a real `prefix__LocalName` frontmatter key?
   *
   * Non-empty, and free of `#` and `/` — the exact rule {@link fromTermIRI}
   * applies to whatever follows the namespace base (see its `/`-rejection note).
   *
   * ⛤ It was extracted from `fromTermIRI`'s `cleanLocal` closure for a SECOND
   * consumer — the nine-namespace hot-path table in
   * `FrontmatterService.normalizeIRI` (ticket `c8fc6793`). That table is GONE as
   * of ticket `6572f3f3` / req `38e3f174`, so the rule has one consumer again.
   * It stays exported and separate on purpose: it is public API, and inlining it
   * back into the closure would make the next caller that needs this verdict
   * write a second literal copy — the very drift below.
   *
   * ⛔ Keep this the single definition. A second literal copy of the rule is the
   * same drift this class's {@link fromTermIRI} docstring warns about, one level
   * down: the two would disagree on exactly the shapes nobody tests.
   */
  static isCleanLocalName(localName: string): boolean {
    return (
      localName.length > 0 &&
      !localName.includes("#") &&
      !localName.includes("/")
    );
  }

  /**
   * The registered namespaces, for consumers that must enumerate them (e.g. a
   * round-trip invariant test). Exposed read-only so the single source of truth
   * stays {@link KNOWN_NAMESPACES}.
   */
  static knownNamespaces(): ReadonlyArray<Namespace> {
    return Namespace.KNOWN_NAMESPACES;
  }
}
