/**
 * @file core/model-table.js
 * **Edit ▸ Compare models…** — several fitted models in columns, the way a paper prints
 * them.
 *
 * Why this is a host feature and not a plugin. The models are already in the output: the
 * user has run OLS, then 2SLS, then fixed effects, and wants the three side by side.
 * Asking a plugin to re-fit all of them in one dialog would duplicate every per-model
 * dialog and still not cover the case where the models come from different plugins —
 * which is exactly the interesting case. So this reads what is already there.
 *
 * It reads DECLARED estimates (`appendTable(..., {model})`), never the rendered cells.
 * "0.522***" and "< .001" are formatting decisions; a comparison that parsed them back
 * into numbers would silently depend on this release's rounding, and would break the
 * moment a plugin changed a format string.
 *
 * Two conventions worth knowing, because both are deliberate:
 *
 *  - **The constant goes last.** Every other term keeps first-appearance order, which is
 *    the order the models were specified in. Econ tables put the intercept at the bottom
 *    and so does this.
 *  - **Stars are a choice, including "none".** The thresholds differ by field —
 *    economics stars at .1/.05/.01, psychology at .05/.01/.001 — so neither is applied
 *    silently, and the legend always names the one in force. "None" is offered because a
 *    table that prints standard errors has already told the reader everything a star
 *    would, and a growing number of journals ban them.
 */
import { escapeHtml } from './plugin-stdlib.js';

/** Star thresholds by convention. Steepest first, so the first match wins. */
export const STAR_SCHEMES = {
  econ: { label: 'Economics — * .10, ** .05, *** .01', cuts: [[0.01, '***'], [0.05, '**'], [0.1, '*']] },
  psych: { label: 'Psychology — * .05, ** .01, *** .001', cuts: [[0.001, '***'], [0.01, '**'], [0.05, '*']] },
  none: { label: 'No stars — the standard errors say it', cuts: [] },
};

/** The stars for a p-value under a scheme. */
export function starsFor(p, scheme = 'psych') {
  if (!Number.isFinite(p)) return '';
  for (const [cut, mark] of STAR_SCHEMES[scheme]?.cuts ?? []) if (p < cut) return mark;
  return '';
}

/** The legend line for a scheme, naming the thresholds actually used. */
export function starLegend(scheme) {
  const cuts = STAR_SCHEMES[scheme]?.cuts ?? [];
  if (!cuts.length) return '';
  // Printed shallowest-first, which is how a reader scans it.
  return [...cuts].reverse().map(([cut, mark]) => `${mark} p < ${String(cut).replace(/^0/, '')}`).join('; ');
}

const fmt = (v, dp = 3) => (Number.isFinite(v) ? v.toFixed(dp) : '');

/**
 * Build the comparison table spec from declared models.
 *
 * @param {Array<{label: string, dv?: string, terms: string[], est: number[], se?: number[],
 *   p?: number[], n?: number, stats?: Array<{label: string, value: string|number}>}>} models
 * @param {{scheme?: string, dp?: number, labels?: string[]}} [opts]
 * @returns {{columns: string[], rows: Array<Array<string|string[]>>, rowHeaders: boolean}}
 */
export function buildComparison(models, opts = {}) {
  const scheme = opts.scheme ?? 'psych';
  const dp = Number.isFinite(opts.dp) ? opts.dp : 3;
  const heads = models.map((m, i) => (opts.labels?.[i] || m.label || `Model ${i + 1}`));

  // The union of terms, in first-appearance order. A term one model does not estimate
  // leaves an EMPTY cell rather than a zero or a dash — "not in this model" and
  // "estimated at zero" are different statements and must not look alike.
  const order = [];
  const seen = new Set();
  for (const m of models) {
    for (const t of m.terms) {
      if (!seen.has(t)) { seen.add(t); order.push(t); }
    }
  }
  const isConst = (t) => /^\(?(Intercept|Constant)\)?$/i.test(t);
  const terms = [...order.filter((t) => !isConst(t)), ...order.filter(isConst)];

  const rows = [];
  for (const t of terms) {
    const cells = models.map((m) => {
      const i = m.terms.indexOf(t);
      if (i < 0) return '';
      const est = `${fmt(m.est?.[i], dp)}${starsFor(m.p?.[i], scheme)}`;
      const se = Number.isFinite(m.se?.[i]) ? `(${fmt(m.se[i], dp)})` : '';
      // A stacked cell: the estimate over its standard error, which is the shape every
      // published regression table uses.
      return se ? [est, se] : est;
    });
    rows.push([t, ...cells]);
  }

  // Fit statistics below the coefficients, N first. Each model may report different
  // ones (R² for OLS, pseudo-R² for a logit), so the union again — by label this time.
  const statLabels = [];
  for (const m of models) {
    for (const s of m.stats ?? []) if (!statLabels.includes(s.label)) statLabels.push(s.label);
  }
  if (models.some((m) => Number.isFinite(m.n))) {
    rows.push(['N', ...models.map((m) => (Number.isFinite(m.n) ? String(Math.round(m.n)) : ''))]);
  }
  for (const label of statLabels) {
    rows.push([label, ...models.map((m) => {
      const hit = (m.stats ?? []).find((s) => s.label === label);
      if (!hit) return '';
      return typeof hit.value === 'number' ? fmt(hit.value, dp) : String(hit.value);
    })]);
  }

  return { columns: ['', ...heads], rows, rowHeaders: true };
}

/**
 * The declared models in a results model, in output order.
 *
 * Matched on `kind === 'table'` AND a non-empty term list, not on the presence of
 * `model`: a CHART block carries a `model` too — its chart model, `{kind, title, axes,
 * points, …}` — so filtering on the key alone offers every scatter plot as a candidate
 * model. That was a real bug, found by running it rather than by reading it, which is why
 * this is an exported function with a test rather than a private method.
 *
 * @param {Array<object>} blocks - a results model from `results.getModel()`.
 */
export function declaredModels(blocks) {
  return (blocks ?? [])
    .filter((b) => b?.kind === 'table' && b.model && Array.isArray(b.model.terms) && b.model.terms.length)
    .map((b) => ({ ...b.model, caption: b.table?.caption || '' }));
}

/**
 * The host feature: a menu item, a picker over the models in the current output, and the
 * table it appends.
 */
export class ModelCompare {
  #menus;
  #results;

  constructor({ menus, results }) {
    this.#menus = menus;
    this.#results = results;
  }

  activate() {
    // Under Edit, beside History and Undo — the three items that operate on the record of
    // what you have already done, rather than on the data.
    this.#menus.register({
      id: 'core:compare-models',
      path: ['Edit'],
      label: 'Compare models…',
      order: 45,
      command: () => this.#open(),
    });
  }

  /** The declared models in the current output, newest last. */
  #models() {
    return declaredModels(this.#results.getModel?.() ?? []);
  }

  #open() {
    const models = this.#models();
    if (models.length < 2) {
      this.#results.appendError(
        models.length === 0
          ? 'No models to compare — run a regression first. Any analysis that reports coefficients can go in a comparison table.'
          : 'Only one model is in the output. Run a second one — a different specification, or the same outcome with another estimator — and compare them.',
      );
      return;
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'ct-dialog ct-dialog--wide';
    dialog.innerHTML = `
      <form method="dialog" class="ct-dialog__form ct-cr">
        <h2 class="ct-dialog__title">Compare models</h2>
        <p class="ct-dialog__hint">Tick the models to put in columns, and name each column
          as it should appear. Coefficients line up by term; a term a model does not
          estimate is left blank.</p>
        <div class="ct-mc__list">
          ${models.map((m, i) => `
            <label class="ct-mc__row">
              <input type="checkbox" name="pick" value="${i}"${i >= models.length - 4 ? ' checked' : ''}>
              <input type="text" name="label" value="${escapeHtml(m.label || `Model ${i + 1}`)}" autocomplete="off">
              <span class="ct-mc__what">${escapeHtml(m.caption || m.dv || '')}</span>
            </label>`).join('')}
        </div>
        <label class="ct-field">Significance stars
          <select name="scheme">
            <option value="psych" selected>${escapeHtml(STAR_SCHEMES.psych.label)}</option>
            <option value="econ">${escapeHtml(STAR_SCHEMES.econ.label)}</option>
            <option value="none">${escapeHtml(STAR_SCHEMES.none.label)}</option>
          </select>
        </label>
        <label class="ct-field">Decimal places
          <input name="dp" type="number" min="0" max="6" step="1" value="3">
        </label>
        <menu class="ct-dialog__buttons">
          <button value="cancel" type="submit">Cancel</button>
          <button value="ok" type="submit" class="ct-dialog__primary">Build table</button>
        </menu>
      </form>`;

    dialog.addEventListener('close', () => {
      const ok = dialog.returnValue === 'ok';
      const picks = [...dialog.querySelectorAll('input[name="pick"]')];
      const labels = [...dialog.querySelectorAll('input[name="label"]')].map((i) => i.value.trim());
      const scheme = dialog.querySelector('select[name="scheme"]').value;
      const dp = Math.max(0, Math.min(6, Math.round(Number(dialog.querySelector('input[name="dp"]').value) || 3)));
      dialog.remove();
      if (!ok) return;
      const chosen = picks.map((p, i) => (p.checked ? i : -1)).filter((i) => i >= 0);
      if (chosen.length < 2) {
        this.#results.appendError('Pick at least two models — a table with one column is the table you already have.');
        return;
      }
      const picked = chosen.map((i) => models[i]);
      const spec = buildComparison(picked, { scheme, dp, labels: chosen.map((i) => labels[i]) });
      const dvs = [...new Set(picked.map((m) => m.dv).filter(Boolean))];
      this.#results.appendTable(spec, {
        caption: `Model Comparison${dvs.length === 1 ? ` — dependent: ${dvs[0]}` : ''}`,
      });
      const legend = starLegend(scheme);
      this.#results.appendText(
        'Standard errors in parentheses.'
        + (legend ? ` ${legend}.` : '')
        + (dvs.length > 1
          ? ` **These models do not share an outcome** (${dvs.join(', ')}), so the columns are not `
            + 'alternative explanations of the same thing — read them as separate results that happen '
            + 'to be printed together.'
          : '')
        + ' A blank cell means that model does not estimate that term, which is not the same as an'
        + ' estimate of zero.',
      );
    });
    document.body.append(dialog);
    dialog.showModal();
  }
}
