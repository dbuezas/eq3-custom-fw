# Branches: `next` for work, `main` for releases

**Open pull requests against `next`, not `main`.**

- **`main` is what the app page serves.** Every push to `main` publishes
  [dbuezas.github.io/eq3-custom-fw](https://dbuezas.github.io/eq3-custom-fw/), and a firmware version
  on `main` is released: it is frozen and never rebuilt under the same number.
- **`next` is the version in development.** Fixes collect there under one version number, and each
  firmware build replaces that version's images. Nothing on `next` is published.
- **A release is merging `next` into `main`.** After that, `next` continues from `main` under the next
  version number.
