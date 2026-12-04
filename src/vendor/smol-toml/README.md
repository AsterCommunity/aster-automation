# smol-toml (vendored)

The TOML parser behind `src/cargo-manifest.ts`, the only way this repository
reads `Cargo.toml`, `Cargo.lock` and `clippy.toml`.

| | |
| --- | --- |
| Upstream | https://github.com/squirrelchat/smol-toml |
| Version | 1.9.1 (npm `smol-toml@1.9.1`) |
| Commit | `69aa050fef018b71799519bb2cbb54f158a0c5f9` (tag `v1.9.1`) |
| npm integrity | `sha512-j7WyPdf0CJoutMzMoPLF/bVXHtKZIT9Rb4eGeEbWw8X2t5oirjPgpL+OpaENZrILYaXqYwnVH+qgUwVbl+pUJQ==` |
| License | BSD-3-Clause, see `LICENSE` |

The files are the package's ESM build (`dist/*.js` and `dist/*.d.ts`) copied
byte for byte from the npm tarball, which npm provenance attests was built
from the commit above by the upstream publish workflow. `dist/index.cjs`, the
CommonJS bundle of the same code, is left out. Nothing here is edited: the
action runs these files directly on node24, so the repository still has no
runtime dependencies and no build step.

Upstream ships TypeScript sources with `.js` import specifiers and a
`const enum`, which node24's type stripping cannot run as-is; that is why the
build output is vendored instead of `src/`.

## Updating

1. `npm pack smol-toml@<version>` in an empty directory and check that the
   tarball's `sha512` matches `npm view smol-toml@<version> dist.integrity`.
2. Read the provenance attestation
   (`https://registry.npmjs.org/-/npm/v1/attestations/smol-toml@<version>`)
   for the source commit, and review the upstream diff since the commit above.
3. Replace every file here except this README with `LICENSE`, `dist/*.js` and
   `dist/*.d.ts` from the tarball (not `dist/index.cjs`).
4. Update the table above and run `npm run validate`.
