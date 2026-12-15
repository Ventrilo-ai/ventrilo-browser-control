# Verifying the Chrome Web Store Extension

Ventrilo Browser Control builds its Chrome extension deterministically (static
pre-rendered PNG icons, sorted ZIP entries, fixed UTC timestamp `1980-01-01`).

The ZIP includes `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.txt` at its root.
The last file includes the PDF.js and Zod license texts. All three files are
covered by the release checksums and the comparison below.

First check
[GitHub Releases](https://github.com/Ventrilo-ai/ventrilo-browser-control/releases)
for the exact store version. If the matching ZIP or attestation is missing, you
cannot verify provenance with this procedure. A tag alone is insufficient.
Replace `X.Y.Z` below with the version being checked. Before the CLI is
published, use the
[source build instructions](README.md#quick-start-three-ways-in) and replace
`npx @ventrilo-ai/browser-control` with `node dist/npm/bin/ventrilo.js`.

## Exact Verification Claim (and Its Limits)

- **What this proves:** The signed `.crx` served by the Chrome Web Store for
  extension ID `lmpoohfhlmpcnkhajlomnblkdaanncip` at version `X.Y.Z` matches the
  GitHub Actions SLSA-attested build of git tag `ext-vX.Y.Z` byte-for-byte on
  every source file, allowing only Chrome Web Store's documented packaging
  transforms (`_metadata/verified_contents.json`, omitting `key` from
  `manifest.json`, and adding
  `update_url: "https://clients2.google.com/service/update2/crx"`).
- **What this does NOT prove:** Verifying the Chrome Web Store extension does
  **not** attest the code currently running on the hosted cloud relay at
  `https://mcp.ventrilo.ai`. If you require end-to-end cryptographic control
  over both the extension and the relay, run
  [Local Zero-Auth Mode](README.md#mode-1-local-zero-auth-chrome-native-messaging--zero-open-tcp-ports)
  or [Self-Host on Cloudflare](SELF-HOSTING.md).

## Step 1: Verify the GitHub SLSA Build Provenance Attestation

Download `ventrilo-extension-store-vX.Y.Z.zip` from the matching `ext-vX.Y.Z`
GitHub Release and verify its build provenance with the GitHub CLI:

```bash
gh attestation verify ventrilo-extension-store-vX.Y.Z.zip \
  --repo Ventrilo-ai/ventrilo-browser-control \
  --signer-workflow Ventrilo-ai/ventrilo-browser-control/.github/workflows/release-extension.yml
```

## Step 2: Verify the Live Chrome Web Store CRX3 Against the Attested ZIP

```bash
npx @ventrilo-ai/browser-control verify \
  --live \
  --expected-zip ventrilo-extension-store-vX.Y.Z.zip
```

The verifier fails closed unless:

1. The CRX3 envelope passes **both** Google's Chrome Web Store publisher proof
   (RSA/ECDSA) **and** Ventrilo's item-key proof
   (`lmpoohfhlmpcnkhajlomnblkdaanncip`).
2. The ZIP archive contains no duplicate entries, case collisions, path
   traversal, symlinks, or unexpected files beyond
   `_metadata/verified_contents.json`.
3. The entire `manifest.json` object matches after validating exact store
   transforms.
4. Every payload file's SHA-256 matches byte-for-byte.

### Checking a Local Chrome Installed Extension Directory

You can also compare an already-installed Chrome profile directory against the
expected ZIP (this mode also permits Chrome's local
`_metadata/computed_hashes.json`):

```bash
npx @ventrilo-ai/browser-control verify \
  --installed-dir "<path-to-Chrome-Profile>/Extensions/lmpoohfhlmpcnkhajlomnblkdaanncip/<version>_0" \
  --expected-zip ventrilo-extension-store-vX.Y.Z.zip
```

_(Note: Chrome runs `image_sanitizer.cc` on icons on install and extracts the
payload onto disk, so `--installed-dir` checks file equality only and does not
authenticate the CRX3 publisher envelope.)_
