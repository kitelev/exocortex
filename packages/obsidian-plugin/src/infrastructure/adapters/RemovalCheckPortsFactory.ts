/**
 * RFC daa1988f Ч2 (leaf b34d65de, req 9000c1d8) — what the core removal check
 * reads in the plugin, on the desktop and on the iPhone alike: everything goes
 * through `vault.adapter` and `requestUrl`, so one factory serves both
 * platforms (Desktop↔Mobile Command Parity — no platform branch here).
 *
 *   - the base: the vault's watermark of the repository, else the stored
 *     revision its mount base records — the plugin has no store, so without a
 *     watermark there is no base and the removal is refused;
 *   - files sync never sends are proven only by the remote tree of the base's
 *     commit, then of the mount base's commit (GitHub only, at most two trees).
 */
import type { App, DataAdapter } from "obsidian";
import {
  FileMountBaseStore,
  FileWatermarkStore,
  GitHubRemoteRepository,
  MOUNT_BASE_STORE_FILENAME,
  WATERMARK_STORE_FILENAME,
  gitHubRemovalTreeReader,
  type RemovalCheckPorts,
  type RemovalFolderEntry,
  type RemovalFolderPort,
  type RemovalRemoteTreeReader,
} from "@kitelev/exocortex-core";
import { GitHubRestClient } from "./GitHubRestClient";
import { LocalSecretsStore } from "./LocalSecretsStore";
import { vaultWatermarkFileIO, webCryptoSha1 } from "./SyncDepsFactory";

/**
 * A vault folder as the removal check reads it: `adapter.list` names files
 * and folders; a folder that does not exist reads as `null`.
 */
export function vaultRemovalFolderPort(adapter: DataAdapter): RemovalFolderPort {
  const nameOf = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
  return {
    list: async (dir: string): Promise<RemovalFolderEntry[] | null> => {
      if (!(await adapter.exists(dir))) return null;
      const listed = await adapter.list(dir);
      return [
        ...listed.files.map((p) => ({ name: nameOf(p), kind: "file" as const })),
        ...listed.folders.map((p) => ({ name: nameOf(p), kind: "dir" as const })),
      ];
    },
    readBytes: async (file: string): Promise<Uint8Array> => new Uint8Array(await adapter.readBinary(file)),
  };
}

/**
 * The ports of the removal check over this vault. The GitHub token is read
 * now (a token set after onload is honoured without a reload, as the REST
 * mount does). `remoteTrees` overrides the GitHub reader (tests).
 */
export async function buildRemovalCheckPorts(opts: {
  app: App;
  remoteTrees?: (owner: string, repo: string) => RemovalRemoteTreeReader;
}): Promise<RemovalCheckPorts> {
  const { app } = opts;
  const adapter = app.vault.adapter;
  const dir = `${app.vault.configDir}/plugins/exocortex`;
  let remoteTrees = opts.remoteTrees;
  if (remoteTrees === undefined) {
    const pat = await new LocalSecretsStore({ app }).getSecret("pat");
    const transport = new GitHubRestClient({ app, pat: pat ?? "" }).restTransport();
    remoteTrees = (owner, repo) =>
      gitHubRemovalTreeReader({
        remote: new GitHubRemoteRepository({ transport, owner, repo }),
        transport,
        owner,
        repo,
      });
  }
  return {
    watermarks: new FileWatermarkStore(vaultWatermarkFileIO(adapter, `${dir}/${WATERMARK_STORE_FILENAME}`)),
    mountBases: new FileMountBaseStore(vaultWatermarkFileIO(adapter, `${dir}/${MOUNT_BASE_STORE_FILENAME}`)),
    // The plugin has no store of revisions.
    storedManifests: async () => [],
    folder: vaultRemovalFolderPort(adapter),
    sha1: webCryptoSha1,
    remoteTrees,
  };
}
