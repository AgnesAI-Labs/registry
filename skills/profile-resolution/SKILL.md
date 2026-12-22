---
name: profile-resolution
description: 解析插件版本与 Profile 编排：semver 选择器、dist-tag、撤回版本排除、bundle 顺序约束与入口 id 冲突。
---

# Profile resolution

在给 Profile 钉版本、编排 bundle 顺序，或在应用 Profile 前核对入口 id 归属时使用本技能。
全部计算都是本地确定性的，不访问网络。

## 工具

| 工具 | 用途 |
| --- | --- |
| `hub_resolve_version` | 把选择器解析成一个精确的未撤回版本 |
| `hub_order_bundles` | 依据 before / after 约束做拓扑排序 |
| `hub_validate_bundle_order` | 校验作者确认过的顺序，但不重排 |
| `hub_resolve_profile` | 解析整个 Profile，输出精确安装规格 |
| `hub_entry_id_conflicts` | 列出被多个包同时占用的入口 id |

## 解析规则

1. 选择器先按 dist-tag 查（例如 `next` 可以指向预发布版），再按精确版本匹配，最后按 semver 范围取最高版本。
2. `latest` 指最高的稳定版；预发布版只有在选择器本身写明预发布时才可能命中。
3. 被撤回（`yanked: true`）的版本永远不参与解析，需要显式改钉到替代版本。
4. 版本记录缺失 `versions` 或包名时返回 `PACKAGE_NOT_FOUND`；范围内没有可用版本时返回 `VERSION_NOT_FOUND`。

## 顺序规则

- `before` / `after` 指向同一个 Profile 里的其它 bundle，不是外部包。
- 拓扑排序以作者输入顺序作为同层 tie-break，冲突时报 `ORDER_CYCLE`。
- 作者已确认发布顺序时用 `hub_validate_bundle_order`：它不重排，只报 `ORDER_CONSTRAINT`。
- 同一个包名出现两次一律报 `DUPLICATE_BUNDLE`。

## 入口冲突

应用 Profile 之前，把待安装的 `{ packageName, version }` 列表交给 `hub_entry_id_conflicts`。
返回结果里每个共享入口 id 只出现一次，并带全部归属包名；返回空数组表示没有冲突。

## 失败处理

工具失败时返回带错误码的文本（例如 `VERSION_NOT_FOUND: ...`）。不要猜测替代版本：
先补齐版本记录或改用明确存在的版本，再重新解析。
