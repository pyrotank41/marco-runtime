// Per-turn hydration of `/.secrets/` — the cleartext-secrets directory
// on the sandbox FS, sibling of `/workspace/` and `/.marco/`.
//
// Writes:
//   - `/.secrets/<NAME>` for every name in `referencedNames` whose
//     value is present in the resolved snapshot.
//
// Wipes the directory first so stale rotated/deleted entries don't
// linger (matches Kubernetes secret-refresh semantics: the file system
// reflects the current state of the secret store at the start of every
// turn). Per-turn cost is one bulk call — the wipe + sequential writes
// are now encapsulated inside AgentImage.hydrateSecrets.
//
// Bulk hydration (#147): the wipeSecretsDir + per-secret writeSecretFile
// loop is collapsed into a single agentImage.hydrateSecrets() call. The
// filtering logic (referencedNames intersection) remains here in the caller
// so the caller still controls the access-control list; the provider just
// does the wipe + writes. Behavior from the FS perspective is identical.
//
// Mirrors `hydrateMarcoDir` in shape so consumers have a single mental
// model: provider + handle in, idempotent write of versioned
// payload. Crucially does NOT touch `/.marco/` (agent definition) or
// `/workspace/` (user data). Secrets get their own root for security
// review clarity — secret material never mingles with anything else.

import type { SandboxHandle } from "../types.js";
import type { AgentImage } from "../types/sandbox.js";

export type ResolvedSecret = {
  /** SHOUTING_SNAKE_CASE; must match `^[A-Z][A-Z0-9_]{0,62}$`. */
  name: string;
  /** Cleartext value to write. */
  value: string;
};

export type HydrateSecretsResult = {
  /**
   * Names that appeared in `referencedNames` but had no matching entry
   * in `secrets`. The caller surfaces this to the SSE stream so the
   * agent can degrade gracefully — typically the Marco builder hasn't
   * set the value yet, or an operator deleted a tenant_secret without
   * removing the version's secret_ref.
   */
  missing: string[];
};

export async function hydrateSecretsDir(opts: {
  provider: AgentImage;
  handle: SandboxHandle;
  /**
   * Resolved {name, value} pairs from the `read_secrets_for_version`
   * RPC. May contain entries the version doesn't reference (the RPC
   * already filters to `secret_refs ∩ tenant_secrets`, so in practice
   * `secrets ⊆ referencedNames`).
   */
  secrets: ResolvedSecret[];
  /**
   * Names from the version's `secret_refs` array — the access-control
   * list. We only write names that appear here, even if the resolver
   * accidentally returns extras. This keeps the on-disk material
   * minimal and matches the principle of least privilege.
   */
  referencedNames: string[];
}): Promise<HydrateSecretsResult> {
  const { provider, handle, secrets, referencedNames } = opts;

  if (referencedNames.length === 0) {
    // Always wipe — even if `referencedNames` is empty — so a version
    // that just dropped its secret_refs gets a clean directory on its
    // first turn. hydrateSecrets with an empty array does the wipe.
    await provider.hydrateSecrets(handle, []);
    return { missing: [] };
  }

  // Build a name → value map; filter to only secrets this version
  // references. Order doesn't matter (one-file-per-secret, no shared
  // state on disk). Collect missing names for the caller to surface.
  const map = new Map(secrets.map((s) => [s.name, s.value]));
  const missing: string[] = [];
  const toWrite: Array<{ name: string; value: Buffer }> = [];

  for (const name of referencedNames) {
    const value = map.get(name);
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    toWrite.push({ name, value: Buffer.from(value, "utf8") });
  }

  // Single bulk call — wipe + writes are encapsulated in fly.ts.
  await provider.hydrateSecrets(handle, toWrite);
  return { missing };
}
