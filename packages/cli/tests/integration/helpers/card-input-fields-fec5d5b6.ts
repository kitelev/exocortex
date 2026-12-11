/**
 * @req:fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6 — the input fields the `card` buttons of the
 * test vault (`card-fixture-5a88440e.ts`) must carry.
 *
 * ⛔ WRITTEN BY HAND from the requirement text and the fixture's schemas — never captured
 * from the command's own output. Shared by the card suites so the whole-document axis of
 * req 5a88440e (A1) and the input-field axes of req fec5d5b6 (I1-I3) hold one expectation.
 */
import { CLASS_PROJECT } from "./card-fixture-5a88440e.js";

export const INPUT_FIELDS_REQ = "fec5d5b6-8496-4f2a-9ef0-ecf4da75bba6";

export interface ExpectedInputField {
  name: string;
  type: string | null;
  label: string;
  required: boolean;
  defaultValue: string | null;
  targetClassUid: string | null;
}

const field = (
  name: string,
  type: string | null,
  label: string,
  extra: { required?: boolean; defaultValue?: string; targetClassUid?: string } = {},
): ExpectedInputField => ({
  name,
  type,
  label,
  required: extra.required ?? false,
  defaultValue: extra.defaultValue ?? null,
  targetClassUid: extra.targetClassUid ?? null,
});

/** Log Time (`LOG_TIME_SCHEMA`), in schema order. */
export const LOG_TIME_FIELDS: ExpectedInputField[] = [
  // `type: string` → the form type `text`; the title is the label.
  field("minutes", "text", "Minutes", { required: true }),
  // `format: asset-reference` on a string → `assetRef`, with its class.
  field("parent", "assetRef", "Parent", { required: true, targetClassUid: CLASS_PROJECT }),
  // A `format` on a non-string type changes nothing; the numeric `default` is text; no `enum`.
  field("count", "integer", "Count", { defaultValue: "2" }),
  // No title → the name is the label; `defaultValue` is the prefill.
  field("when", "date", "when", { defaultValue: "2026-12-24" }),
  // No `type` at all → `null`; required.
  field("note", null, "Note", { required: true }),
  // A non-string title → the name; a non-string targetClassUid → `null`.
  field("owner", "assetRef", "owner"),
  // A union `type` (an array) is not a string → `null`.
  field("kind", null, "Kind"),
  // An empty title is a string → the empty label; an empty `default` is the empty prefill.
  field("memo", "text", "", { defaultValue: "" }),
];

/** The hidden Archive: one optional field. */
export const ARCHIVE_FIELDS: ExpectedInputField[] = [field("reason", "text", "Reason")];
