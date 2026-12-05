/**
 * Host label of a watermark record (RFC abf58840 §Ч3, req bd51bdfc п. 11).
 *
 * The sync key `owner/repo#branch` carries no host, so the same key on a
 * second host (a vault moved from github.com to a self-hosted GitLab under a
 * group named like the GitHub owner) would read the first host's base as its
 * own: a 3-way base from a repository the merge never saw. The record
 * therefore carries the host it was written for — by the pattern of
 * `spaceKind`: only when it is not the default, so every GitHub record keeps
 * its bytes (req f54823ff), and a record without the label reads as
 * `github.com`.
 *
 * Pure helpers; every reader of a record for a spec goes through
 * {@link foreignWatermarkHost}, every writer through {@link labelWatermark}.
 */

import { GITHUB_HOST } from "./spaceSpecCore";
import type { SyncRepoSpec, WatermarkRecord } from "./syncTypes";

/** Host of the spec's source: its label, `github.com` when absent. */
export function specSourceHost(spec: Pick<SyncRepoSpec, "host">): string {
  return spec.host ?? GITHUB_HOST;
}

/** Host a record was written for: its label, `github.com` when absent. */
export function watermarkSourceHost(record: Pick<WatermarkRecord, "host">): string {
  return record.host ?? GITHUB_HOST;
}

/**
 * The host of `record` when it was written for ANOTHER host than the spec's
 * source — the record is then not this spec's base. `null` when there is no
 * record or the hosts agree.
 */
export function foreignWatermarkHost(
  spec: Pick<SyncRepoSpec, "host">,
  record: Pick<WatermarkRecord, "host"> | null,
): string | null {
  if (record === null) return null;
  const recorded = watermarkSourceHost(record);
  return recorded === specSourceHost(spec) ? null : recorded;
}

/**
 * The record as it is stored for `spec`: the spec's host as `host` when it
 * is not `github.com`, no `host` key at all for `github.com`. A record that
 * already has the right shape is returned as is (same object, same key
 * order), so a GitHub write is byte-identical to the write before the label.
 */
export function labelWatermark(
  spec: Pick<SyncRepoSpec, "host">,
  record: WatermarkRecord,
): WatermarkRecord {
  const host = specSourceHost(spec);
  if (host === GITHUB_HOST) {
    if (record.host === undefined) return record;
    const rest: WatermarkRecord = { ...record };
    delete rest.host;
    return rest;
  }
  return record.host === host ? record : { ...record, host };
}

/**
 * The note a report of a record of another host adds when the record carries
 * no label: it reads as github.com, and a GitLab sync before the label wrote
 * such records too — without the note «written for host github.com» on a
 * GitLab-only device reads as nonsense.
 */
export function unlabelledRecordNote(record: Pick<WatermarkRecord, "host"> | null): string {
  return record !== null && record.host === undefined ? UNLABELLED_RECORD_NOTE : "";
}

/** The note itself — one text for the engine's refusal, parity and parked staleness. */
export const UNLABELLED_RECORD_NOTE =
  " (the record carries no host label and reads as github.com — records written before the label, by a GitLab sync too, read the same way)";
