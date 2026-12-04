/**
 * Shared guard for the writer-side verbs `create` (and `create-batch`, which
 * plans through it) and `set-property`: refuse a value that the graph would
 * read as PLAIN TEXT when the property holds references (req
 * `a57f31cd-18e6-449d-9351-ae0d3736c7f0`, ticket 9d6cd367).
 *
 * The incident: `set-property <asset> --property req__Change_modifies --value foo`
 * exited 0 and wrote the literal `foo` into a property whose range is
 * `req__Requirement`; a query over its super-property returned `"foo"` next to
 * the real requirements. The writer checked the property NAME (c616a289), that
 * a wikilink RESOLVES, and the range of ONE property (`exo__Asset_isDefinedBy`,
 * b2f31fcb) — never the FORM of the value on the other reference properties.
 *
 * ## Which properties: decided by the collector, not by the metaclass alone
 *
 * `PropertyNameValidator.referenceRange` answers. A def counts when its
 * metaclass is in the `exo__ObjectProperty` closure AND every declared range
 * names a mounted class that is not a property metaclass (a datatype marker such
 * as `exo__StringProperty`, or `exo__Property`, whose values are property names)
 * and not an `xsd` / `rdf` / `rdfs` datatype. The metaclass alone is
 * not enough: the live TBox hangs `exo__BooleanProperty` under
 * `exo__ObjectProperty` and gives some `exo__ObjectProperty` defs an
 * `xsd:integer` or `exo__StringProperty` range — measured on the live corpus,
 * a metaclass-only check would have refused thousands of legitimate values.
 *
 * ## Which values: the ones the RDF converter emits as a plain literal
 *
 * {@link isPlainTextForReference} mirrors `NoteToRDFConverter.valueToRDFObject`
 * for a string: surrounding quotes stripped (`removeQuotes`), then ONE wikilink
 * (`extractWikilink`'s `/^\[\[([^\]]+)\]\]$/`) or a `prefix__Name` (the same
 * `Namespace.fromPropertyKey` + local-name gate as `isClassReference` /
 * `expandClassValue`) is read as a resource. ⛔ An unquoted value is NOT trimmed,
 * exactly like `removeQuotes`: the writer keeps edge whitespace (#4014), and
 * ` [[uid]]` lands in the graph as a literal — so it is refused here too.
 * Three more forms pass because the engine reads them on purpose even though the
 * converter does not turn them into an IRI, and only those: a CURIE whose prefix a
 * loader resolves — `xsd:` (`xsdDatatypeIRI`, req b0ad1160) and `sh:`
 * (`ShapeLoader`); `rdf:` / `rdfs:` / `owl:` / `skos:` stay literals in the graph,
 * so they are refused — an `http(s)` IRI (sources, `ShapeLoader.datatypeRangeToIRI`),
 * and a substitution token `$name…` (command groundings). Numbers and YAML booleans pass
 * too: a number under a class range is a defect of the ontology, not of the write.
 * The bare `uid|label` pair is refused: the command engine tolerates it, the graph
 * reads it as text.
 */
import { Namespace } from "@kitelev/exocortex-core";
import type { PropertyNameValidator } from "../services/PropertyNameValidator.js";

/**
 * `NoteToRDFConverter.removeQuotes`: one surrounding pair of quotes is stripped;
 * an unquoted value comes back AS IS — untrimmed, as the converter returns it.
 */
function removeQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.substring(1, trimmed.length - 1);
  }
  return value;
}

const ONE_WIKILINK = /^\[\[([^\]]+)\]\]$/;
const CURIE = /^(?:xsd|sh):[A-Za-z_][\w.-]*$/;
const ABSOLUTE_IRI = /^https?:\/\/\S+$/;
const TOKEN = /^\$[A-Za-z_]\S*$/;
const NUMBER = /^[+-]?\d+(\.\d+)?$/;
const BOOLEAN = /^(?:true|True|TRUE|false|False|FALSE)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Would this STRING land in the graph as plain text under a reference property?
 * `false` for every form listed in the module docblock, and for an EMPTY value
 * (judged by the older rules: `set-property` refuses `""`, req 501cdf2c; for
 * `create` it stays a legal form). A value of spaces only is NOT empty: the older
 * rules let it through, and the graph would read it as a literal — refused here.
 */
export function isPlainTextForReference(value: string): boolean {
  const clean = removeQuotes(value);
  if (clean.length === 0) return false;
  if (ONE_WIKILINK.test(clean)) return false;
  if (!/\s/.test(clean)) {
    const parsed = Namespace.fromPropertyKey(clean);
    if (parsed !== null && !/[\s()]/.test(parsed.localName)) return false;
  }
  if (ABSOLUTE_IRI.test(clean)) return false;
  if (CURIE.test(clean)) return false;
  if (TOKEN.test(clean)) return false;
  if (NUMBER.test(clean)) return false;
  if (BOOLEAN.test(clean)) return false;
  return true;
}

/**
 * Fail-loud guard. Throws when ANY string value of `rawValue` (a scalar or an
 * array — every element is checked) would be plain text under a
 * reference-valued `property`; returns quietly for every other property and
 * for every non-string value.
 */
export async function assertReferenceValues(
  property: string,
  rawValue: unknown,
  validator: PropertyNameValidator,
  verb: string,
): Promise<void> {
  const values = Array.isArray(rawValue) ? rawValue : [rawValue];
  const strings = values.filter((v): v is string => typeof v === "string");
  if (strings.length === 0) return;
  const range = await validator.referenceRange(property);
  if (range === undefined) return;
  for (const value of strings) {
    if (!isPlainTextForReference(value)) continue;
    const clean = removeQuotes(value);
    const hint = UUID.test(clean.trim())
      ? ` It looks like an asset uid — wrap it: "[[${clean.trim()}]]".`
      : "";
    throw new Error(
      `Refusing to write ${JSON.stringify(value)} into "${property}": it is a reference property ` +
        `(range ${range.join(", ")}), and this value would land in the graph as plain text, not as a link. ` +
        `${verb} writes references as one wikilink to an existing asset, a prefix__Name, an xsd: or sh: CURIE, ` +
        `an http(s) IRI or a $ token — with no space at either edge.${hint}`,
    );
  }
}
