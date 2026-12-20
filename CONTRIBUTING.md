# Branches: `next` for firmware, `main` for everything else

**Firmware changes: open pull requests against `next`. Everything else (the web page, the recovery
tools, the docs): against `main`.**

- **`main` is what the app page serves.** Every push to `main` publishes
  [dbuezas.github.io/eq3-custom-fw](https://dbuezas.github.io/eq3-custom-fw/), and a firmware version
  on `main` is released: it is frozen and never rebuilt under the same number.
- **`next` is the firmware version in development.** Every firmware release asks owners to reflash
  their thermostats, so a release should be worth it, not one per small fix. Firmware fixes collect
  on `next` under one version number, and each firmware build replaces that version's images. Nothing
  on `next` is published.
- **The page and the tools go straight to `main`**, because they reach people without a reflash, as
  long as they work with every released firmware. A change that needs firmware only `next` has goes
  to `next` too.
- **A release is merging `next` into `main`.** After that, `next` continues from `main` under the next
  version number.
- **A fix names its issue: `Fixes #N` in the commit message.** GitHub closes an issue when that commit
  reaches `main`: at once for a fix on `main`, at the release for a fix on `next`, so the release
  closes every fixed firmware issue at once. On a pull request, put `Fixes #N` in the commit message
  too, not only in the description. A firmware fix waiting on `next` carries the `fixed in next` label.
