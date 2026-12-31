# Desktop release signatures

The default build has no publisher key pinned. It continues to verify the GitHub digest,
size, version and exact download path. Independent publisher verification needs a
maintainer-controlled trust anchor. These instructions apply to distributions opting in.

1. Verify an independently maintained Ed25519 publisher public key with the owner.
   Add its SPKI PEM string to `PUBLISHERS` in `desktop/update.js` before building.
   Distribute that initial trusted build through a separately verified channel.
2. Keep the signing key offline. Verify the three release ZIPs on a trusted signing
   computer. From a trusted checkout run
   `node scripts/desktop-manifest.cjs sign YYYY.MM.DD.NN release < /secure/publisher.pem`.
   Use the version without the tag prefix and the final release file names.
3. Upload only `desktop-signatures.json` alongside the three ZIPs. Until it is
   available, pinned desktops refuse that update. This is a separate manual release
   step. Do not put the signing key into the build or publishing workflow.
4. For offline verification, keep the trusted checkout with the pinned key.
   Copy all three packages and the manifest into one directory and run
   `node scripts/desktop-manifest.cjs verify YYYY.MM.DD.NN release`. Stop on any
   error. Keep the previous verified package and a matching data backup for rollback.

For rotation, ship a transition build containing both public keys, signed by the
old publisher. After upgrading clients, sign a build containing only the new key
with the new publisher. Older clients need the verified manual path. If the old key
is lost or compromised, distribute a clean new trust anchor out of band.
