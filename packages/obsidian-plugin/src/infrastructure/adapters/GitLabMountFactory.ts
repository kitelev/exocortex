import type { App } from "obsidian";
import { FileMountBaseStore, MOUNT_BASE_STORE_FILENAME } from "@kitelev/exocortex-core";

import { GitHubRestClient } from "./GitHubRestClient";
import { GitLabAssetSpaceMounter } from "./GitLabAssetSpaceMount";
import { LocalSecretsStore } from "./LocalSecretsStore";
import { RestAssetSpaceMount } from "./RestAssetSpaceMount";
import { vaultWatermarkFileIO, webCryptoSha1 } from "./SyncDepsFactory";
import { GITLAB_PAT_SECRET_KEY } from "./SyncHostBinding";

/**
 * The `vault.adapter` writer of a GitLab mount (req de7e45bc п. 8): a
 * {@link RestAssetSpaceMount} recording the first-sync base into the same
 * device-local file the sync engine reads (`exosync-mountbase.local.json`, as
 * `buildRestAssetSpaceMount` and `SyncDepsFactory` build it). Its GitHub client
 * is required by the constructor and never used by `mountRevision` — no GitHub
 * token is read for a GitLab mount.
 */
export function buildGitLabRestMount(app: App): RestAssetSpaceMount {
  const mountBasePath = `${app.vault.configDir}/plugins/exocortex/${MOUNT_BASE_STORE_FILENAME}`;
  const mountBaseStore = new FileMountBaseStore(vaultWatermarkFileIO(app.vault.adapter, mountBasePath));
  return new RestAssetSpaceMount({ app, client: new GitHubRestClient({ app, pat: "" }), mountBaseStore });
}

/**
 * The GitLab knowledge-pack mounter (req de7e45bc п. 8, RFC abf58840 Ф6), built
 * per invocation so the device pin and the GitLab token are read at command
 * time. Cross-platform: `vault.adapter` + `requestUrl`. The GitLab secret
 * (`gitlab-pat`) is read only after the host checks.
 */
export function buildGitLabAssetSpaceMounter(opts: { app: App }): GitLabAssetSpaceMounter {
  const { app } = opts;
  const restMount = buildGitLabRestMount(app);
  const secretsStore = new LocalSecretsStore({ app });
  return new GitLabAssetSpaceMounter({
    adapter: app.vault.adapter,
    getToken: () => secretsStore.getSecret(GITLAB_PAT_SECRET_KEY),
    hasMountedPacks: async () => (await restMount.listMountedAssetSpaces()).length > 0,
    mountRevision: (owner, repo, submodulePath, revision) =>
      restMount.mountRevision(owner, repo, submodulePath, revision),
    sha1: webCryptoSha1,
  });
}
