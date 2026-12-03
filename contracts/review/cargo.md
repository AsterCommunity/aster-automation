# AsterCommunity review guidelines: Cargo manifests

Applies to `**/Cargo.toml` in every AsterCommunity repository.

- Dependency versions live in the root `[workspace.dependencies]`. Members inherit them with `workspace = true` and keep only their own `optional` flags and capability features.
- Inheritance must not silently widen TLS, backend or other feature boundaries. If any consumer disables default features, the workspace declaration disables them too.
- Shared and domain crates never select a database TLS backend: no `sea-orm` or `sqlx` TLS features. The product selects it once, on `aster_forge_db`.
- `aster_forge_*` dependencies are pinned exactly (`=x.y.z`).
- GPL-licensed dependencies are not accepted. `cargo-deny` ignores list only advisories the lockfile currently hits.
- In AsterForge, every crate declares `[package.metadata.aster-forge] layer` and `same-layer-deps` (RFC 0001). Normal and build dependencies, optional ones included, point only to a lower layer or to a listed same-layer crate. Flag any new entry in the layer check's exception list.
