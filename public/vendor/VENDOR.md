# Vendored files

Official npm packages from registry.npmjs.org, copied unchanged. Both are MIT licensed
(see the LICENSE files here). The presets inside the pack were written by many MilkDrop authors;
each preset's name credits them.

| Package | Version | Tarball | Tarball integrity (matches the registry) |
|---|---|---|---|
| butterchurn | 2.6.7 | https://registry.npmjs.org/butterchurn/-/butterchurn-2.6.7.tgz | `sha512-BJiRA8L0L2+84uoG2SSfkp0kclBuN+vQKf217pK7pMlwEO2ZEg3MtO2/o+l8Qpr8Nbejg8tmL1ZHD1jmhiaaqg==` |
| butterchurn-presets | 2.4.7 | https://registry.npmjs.org/butterchurn-presets/-/butterchurn-presets-2.4.7.tgz | `sha512-4MdM8ripz/VfH1BCldrIKdAc/1ryJFBDvqlyow6Ivo1frwj0H3duzvSMFC7/wIjAjxb1QpwVHVqGqS9uAFKhpg==` |

| File here | From | SHA-256 |
|---|---|---|
| butterchurn.min.js | butterchurn `lib/` | `4e67421bc18d48fac4a6ff4e69e2778f770737fbdd4e323438da154085b4818d` |
| butterchurnPresetsMinimal.min.js | butterchurn-presets `lib/` | `735ffa0f80a9370ea931686cb5443b180cc8ca100e01d271ce9b428240f00414` |

Browser features needed: WebGL 2 (Chromium 56 or later) and permission to use `new Function`
(granted to `viz.html` only). No WebAssembly. A Web Audio context is not needed.
