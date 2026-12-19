# Branches: `next` for work, `main` for releases

**Open pull requests against `next`, not `main`.**

- **`main` is what the app page serves.** Every push to `main` publishes
  [dbuezas.github.io/eq3-custom-fw](https://dbuezas.github.io/eq3-custom-fw/), and a firmware version
  on `main` is released: it is frozen and never rebuilt under the same number.
- **`next` is the version in development.** Fixes collect there under one version number, and each
  firmware build replaces that version's images. Nothing on `next` is published.
- **A release is merging `next` into `main`.** After that, `next` continues from `main` under the next
  version number.
- **A fix names its issue: `Fixes #N` in the commit message.** GitHub closes an issue only when that
  commit reaches `main`, so the issue stays open until the fix is released, and the release closes
  every fixed issue at once. On a pull request to `next`, put `Fixes #N` in the commit message too,
  not only in the description. Until then the issue carries the `fixed in next` label.
