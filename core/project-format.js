/**
 * @file project-format.js
 * #236 — what happens when a project and the app that opens it disagree about the
 * format, in BOTH directions.
 *
 * ## The two directions, and why only one of them was handled
 *
 * Forward compatibility is the one nobody writes until it has already cost something.
 * A project saved by a newer CrossTab, opened in an older one, does not announce
 * itself: the manifest parses, the unknown fields are ignored, and the project opens
 * *wrong* — missing whatever the new fields carried. The existing recovery path then
 * reports it as "its data may be damaged", which is both false and the worst possible
 * advice, because the natural response to that sentence is to delete the file.
 *
 * `.crosstab` bundles already wrote a `formatVersion` and **nothing ever read it**.
 * Stored projects did not write one at all. So the first half of this module is a
 * version on both, and a guard that refuses clearly instead of failing oddly.
 *
 * The other direction is quieter and is what #236 names: opening an OLD project in a
 * NEW app silently migrates it on the next save, and the user finds out when a
 * colleague on last term's build cannot open it. One sentence at open time —
 * "this project will not open in older versions of CrossTab" — is the whole fix.
 *
 * ## Why a pinned build makes this urgent rather than theoretical
 *
 * Until #233 there was one CrossTab and it moved forward together. A dated snapshot
 * handed to a class means two builds in use at once, by people who share files, for a
 * whole term — the exact population this module is for. And the accepted residual risk
 * recorded in TODO.md makes it sharper still: OPFS is ORIGIN-scoped, so a pinned build
 * at `/crosstab/2026-fall/` shares project storage with the live build on the same
 * origin. The same project really can be opened by both, alternately.
 *
 * ## What "absent" means, which differs per format and is not a detail
 *
 * A stored `project.json` written before this file existed has no version, and there
 * is no older SHAPE to migrate from — nothing changed, the field is simply new. So
 * absent reads as current and warns about nothing. A `.crosstab` manifest without one
 * is a genuine v1 export (a derived snapshot rather than a raw op log, a distinction
 * `importProjectBundle` already handles), so absent reads as 1. Getting this backwards
 * would make every existing project announce a migration that did not happen, which is
 * how a warning teaches people to ignore warnings.
 */

/**
 * The stored project (`project.json`).
 *
 * **1 is the first version that is written down**, not the first format. Bump it only
 * when an older build would read a project of this shape WRONGLY — a new field it
 * ignores is not a bump, because ignoring it costs nothing; a changed meaning for an
 * existing field is.
 */
export const PROJECT_FORMAT = 1;

/** The `.crosstab` bundle manifest. v2 carries the raw op log; v1 was a derived
 *  snapshot. Lives here, with its guard, rather than in `project-bundle.js`. */
export const BUNDLE_FORMAT = 2;

/**
 * Compare a file's format against this build's.
 *
 * @param {*} found - whatever the manifest had; anything non-numeric counts as absent
 * @param {object} opts
 * @param {number} opts.current - what this build writes
 * @param {number} [opts.whenAbsent] - what a missing field means (see the file comment)
 * @param {string} [opts.what] - 'project' | 'bundle', for the wording
 * @returns {{state: 'ok'|'older'|'newer', found: number, current: number, message: string}}
 *   `message` is empty for 'ok' and is a complete user-facing sentence otherwise.
 */
export function checkFormat(found, { current, whenAbsent = current, what = 'project' } = {}) {
  const v = Number.isFinite(found) ? Number(found) : whenAbsent;
  const noun = what === 'bundle' ? 'file' : 'project';
  if (v > current) {
    return {
      state: 'newer',
      found: v,
      current,
      // Names both numbers and both remedies. The one thing it must never do is
      // suggest the file is broken: it is not, and this build is the older party.
      message: `This ${noun} was saved by a newer version of CrossTab (format ${v}; `
        + `this build reads ${current}). Nothing is wrong with it — update CrossTab, or `
        + `open it in the version that saved it.`,
    };
  }
  if (v < current) {
    return {
      state: 'older',
      found: v,
      current,
      message: `This ${noun} was saved in an older CrossTab format (${v}) and will be `
        + `updated to format ${current} when you next save. After that it will not open `
        + `in older versions of CrossTab. Export a copy first if someone else needs the `
        + `old format.`,
    };
  }
  return { state: 'ok', found: v, current, message: '' };
}

/**
 * The guard, as a throw.
 *
 * Carries `code` so a caller can tell "this build is too old" from "these bytes are
 * damaged" — the two land in the same `catch`, and the recovery message for damage
 * tells the user to delete the file.
 *
 * @param {*} found
 * @param {object} opts - as {@link checkFormat}
 * @returns {{state: string, message: string}} the same verdict, when it is safe to go on
 * @throws {Error & {code: string}} when the file is from a newer build
 */
export function assertReadableFormat(found, opts) {
  const verdict = checkFormat(found, opts);
  if (verdict.state === 'newer') {
    const err = new Error(verdict.message);
    err.code = 'format-too-new';
    err.foundFormat = verdict.found;
    err.readsFormat = verdict.current;
    throw err;
  }
  return verdict;
}

/** Whether an error came from the guard above, for a caller choosing its wording. */
export function isFormatError(err) {
  return err?.code === 'format-too-new';
}
