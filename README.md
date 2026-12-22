# @agh-plugin-hub/registry

Deterministic plugin version resolution and Profile planning for AGH agents.

This package ports the upstream Plugin Hub registry library (0.5.0) onto
the AGH plugin surfaces. The
upstream module is a pure computation library with no network calls: it resolves
exact plugin versions, excludes withdrawn builds, orders profile bundles,
validates a confirmed bundle sequence and reports entry id conflicts. AGH loads
plugins, not library imports, so every function is exposed as a read-only tool
and the rules are bundled as one skill.

## Tools

| Tool | What it does |
| --- | --- |
| `hub_resolve_version` | Resolve one selector (dist-tag, exact version or semver range) to an exact non-yanked version |
| `hub_order_bundles` | Topologically order profile bundles from `before` / `after` constraints |
| `hub_validate_bundle_order` | Validate an author-confirmed sequence without reordering it |
| `hub_resolve_profile` | Resolve a whole profile into exact install specs |
| `hub_entry_id_conflicts` | Report entry ids claimed by more than one package |

All five tools are read-only, concurrency safe, local-only (`isOpenWorld: false`)
and never reach the network.

## Rules

- A selector is looked up in `distTags` first, then matched exactly, then treated
  as a semver range.
- `latest` resolves to the highest stable version; pre-releases only match a
  selector that itself names a pre-release.
- Versions marked `yanked: true` are never selected.
- `before` / `after` reference other bundles in the same profile. Duplicate
  package names raise `DUPLICATE_BUNDLE`, cycles raise `ORDER_CYCLE`, and a
  confirmed order that is not respected raises `ORDER_CONSTRAINT`.
- Builtin bundles resolve from their own declared version without a registry
  record.

## Input shape

```json
{
  "plugin": {
    "packageName": "@example/memory",
    "distTags": { "latest": "2.1.0", "next": "3.0.0-beta.1" },
    "versions": [
      { "version": "2.0.0", "yanked": false, "source": { "kind": "npm", "installSpec": "@example/memory@2.0.0" } },
      { "version": "2.1.0", "yanked": false, "source": { "kind": "npm", "installSpec": "@example/memory@2.1.0" } },
      { "version": "2.2.0", "yanked": true }
    ]
  },
  "selector": "latest"
}
```

## Skill

`skills/profile-resolution/SKILL.md` documents the same rules for agents, so a
session can plan a profile without re-deriving the semantics.

## License

MIT. This is an independent community package and is not affiliated with the
upstream vendor.
