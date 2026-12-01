/**
 * @file roundtrip-oracle.test.mjs
 * The round-trip oracle has to FAIL. That is the whole job.
 *
 * A comparison that cannot fail proves nothing — the lesson from the transcription
 * epic, where every check ran the one case in which working and broken agreed. So
 * before the oracle is pointed at a real format, each kind of loss it claims to detect
 * is shown to trip it: a dropped row, a dropped column, a changed type, a lost value
 * label, a lost user-missing code, a changed cell, and the one everybody's CSV writer
 * gets wrong — an empty string coming back as null.
 *
 * The declared-loss mechanism is tested in both directions too. Accepting a loss that
 * is real must silence it; accepting one that has since been FIXED must raise
 * `stale-expectation`, or an accepted loss becomes a place bugs can hide forever.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { snapshot, diffSnapshots, isMissing, NASTY, formatReport } =
  await import('../scripts/roundtrip-oracle.mjs');

/** A snapshot of the fixture, as the store would hand it back. */
function snapOf(mutate = (v, c) => ({ variables: v, columns: c })) {
  const variables = JSON.parse(JSON.stringify(NASTY.variables));
  const columns = JSON.parse(JSON.stringify(NASTY.columns));
  const m = mutate(variables, columns) ?? { variables, columns };
  const rows = (m.columns[m.variables[0].name] ?? []).map((_, i) => {
    const r = {};
    for (const v of m.variables) r[v.name] = m.columns[v.name][i];
    return r;
  });
  return snapshot({ variables: m.variables, rows });
}

const kinds = (d) => d.findings.map((f) => f.kind);

test('an unchanged trip is clean', () => {
  const d = diffSnapshots(snapOf(), snapOf());
  assert.ok(d.ok, formatReport('identity', d));
});

test('a dropped row is caught', () => {
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    for (const k of Object.keys(c)) c[k] = c[k].slice(0, 4);
    return { variables: v, columns: c };
  }));
  assert.ok(kinds(d).includes('rows'), formatReport('rows', d));
});

test('a dropped column is caught — and named', () => {
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    const keep = v.filter((x) => x.name !== 'site');
    delete c.site;
    return { variables: keep, columns: c };
  }));
  const f = d.findings.find((x) => x.kind === 'column-lost');
  assert.ok(f, formatReport('column', d));
  assert.equal(f.column, 'site');
});

test('a changed type is caught, even when every value still reads the same', () => {
  // The QDPX factor→string case: "Clinic" is still "Clinic", but the column no longer
  // knows it was coded.
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    v.find((x) => x.name === 'site').type = 'string';
    return { variables: v, columns: c };
  }));
  assert.ok(kinds(d).includes('type'), formatReport('type', d));
});

test('lost value labels and lost user-missing codes are each caught', () => {
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    delete v.find((x) => x.name === 'site').valueLabels;
    delete v.find((x) => x.name === 'coded_missing').missingValues;
    return { variables: v, columns: c };
  }));
  assert.ok(kinds(d).includes('value-labels'), formatReport('labels', d));
  assert.ok(kinds(d).includes('missing-values'), formatReport('missing', d));
});

test('a changed cell is caught, reported once, with a count of the rest', () => {
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    c.wait_mins = [10, 99, 5, 98, 15, 0];
    return { variables: v, columns: c };
  }));
  const f = d.findings.find((x) => x.kind === 'values');
  assert.ok(f, formatReport('values', d));
  assert.match(f.detail, /row 2/, 'the first divergent row is the one worth naming');
  assert.match(f.detail, /1 more/, 'and the reader is told it is not the only one');
});

test('THE CLASSIC: an empty string coming back as null is caught', () => {
  // Every naive writer loses this, and it is invisible in a spot check: the cell looks
  // blank either way. `response` row 6 is "" in the fixture for exactly this test.
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    c.response = [...c.response.slice(0, 5), null];
    return { variables: v, columns: c };
  }));
  const f = d.findings.find((x) => x.kind === 'values' && x.column === 'response');
  assert.ok(f, formatReport('empty-vs-null', d));
  assert.match(f.detail, /""/);
});

test('null and NaN are the same absence, so a float column does not false-alarm', () => {
  assert.ok(isMissing(null) && isMissing(undefined) && isMissing(NaN));
  assert.ok(!isMissing('') && !isMissing(0), 'empty string and zero are values');
  const d = diffSnapshots(snapOf(), snapOf((v, c) => {
    c.score = [...c.score.slice(0, 5), NaN]; // was null
    return { variables: v, columns: c };
  }));
  assert.ok(d.ok, formatReport('missing-spelling', d));
});

test('a renamed column is not a loss when the format is allowed to rename it', () => {
  const after = snapOf((v, c) => {
    v.find((x) => x.name === 'response').name = 'text';
    c.text = c.response;
    delete c.response;
    return { variables: v, columns: c };
  });
  const bare = diffSnapshots(snapOf(), after);
  assert.ok(kinds(bare).includes('column-lost'), 'unannounced, a rename IS a loss');
  const allowed = diffSnapshots(snapOf(), after, { rename: { response: 'text' } });
  assert.ok(allowed.ok, formatReport('rename', allowed));
});

test('a column the format legitimately ADDS can be ignored, others cannot', () => {
  const after = snapOf((v, c) => {
    v.push({ name: 'doc_name', type: 'string', measurementLevel: 'nominal', label: null });
    c.doc_name = ['a', 'b', 'c', 'd', 'e', 'f'];
    return { variables: v, columns: c };
  });
  assert.ok(kinds(diffSnapshots(snapOf(), after)).includes('column-added'));
  assert.ok(diffSnapshots(snapOf(), after, { ignoreColumns: ['doc_name'] }).ok);
});

test('a declared loss is silenced — and only the one declared', () => {
  const after = snapOf((v, c) => {
    v.find((x) => x.name === 'site').type = 'string';
    delete v.find((x) => x.name === 'site').valueLabels;
    return { variables: v, columns: c };
  });
  const partial = diffSnapshots(snapOf(), after, { expected: [{ kind: 'type', column: 'site' }] });
  assert.deepEqual(kinds(partial), ['value-labels'], 'declaring one loss must not hide its neighbour');
});

test('a declared loss that stopped happening is REPORTED, not quietly tolerated', () => {
  // Otherwise every fix leaves a permanent blind spot behind it.
  const d = diffSnapshots(snapOf(), snapOf(), { expected: [{ kind: 'type', column: 'site' }] });
  assert.deepEqual(kinds(d), ['stale-expectation'], formatReport('stale', d));
  assert.match(d.findings[0].detail, /stop claiming it/);
});

test('plugin records are compared by content, so new ids are fine and a lost coding is not', () => {
  const codes = [{ name: 'foo', color: '#E69F00' }, { name: 'baz', color: '#56B4E9' }];
  const codings = [{ code: 'foo', quote: 'wonderful' }, { code: 'baz', quote: 'Terrible' }];
  const before = snapshot({ variables: [], rows: [], records: { codes, codings } });
  const same = snapshot({ variables: [], rows: [], records: { codes: [...codes].reverse(), codings } });
  assert.ok(diffSnapshots(before, same).ok, 'order is not meaning');

  const lost = snapshot({ variables: [], rows: [], records: { codes, codings: [codings[0]] } });
  const d = diffSnapshots(before, lost);
  assert.ok(kinds(d).includes('records'), formatReport('records', d));
  assert.match(d.findings.find((f) => f.kind === 'records').detail, /2 out, 1 back/);
});

test('a coding that comes back attached to the wrong code is caught', () => {
  const before = snapshot({ variables: [], rows: [], records: { codings: [{ code: 'foo', quote: 'wonderful' }] } });
  const after = snapshot({ variables: [], rows: [], records: { codings: [{ code: 'baz', quote: 'wonderful' }] } });
  assert.ok(kinds(diffSnapshots(before, after)).includes('records'));
});

test('the fixture carries the cases formats actually lose', () => {
  // Guards the fixture itself: a later tidy-up that removes the empty string or the
  // colliding column names would silently weaken every round trip built on it.
  const names = NASTY.variables.map((v) => v.name);
  assert.ok(names.includes('name') && names.includes('source'), 'the QDPX collision case');
  assert.ok(NASTY.columns.response.includes(''), 'the empty-string case');
  assert.ok(NASTY.columns.score.includes(null), 'the null-in-a-float case');
  assert.ok(NASTY.variables.some((v) => v.valueLabels), 'the value-label case');
  assert.ok(NASTY.variables.some((v) => v.missingValues), 'the user-missing case');
  assert.match(NASTY.columns.response.join(''), /[—…«»看]/, 'the unicode case');
  assert.match(NASTY.columns.response.join(''), /"/, 'the embedded-quote case');
});

test('one expectation covers every finding it matches — a claim about the FORMAT', () => {
  // "CSV carries no variable labels" is one statement whether the dataset has three
  // columns or three hundred, so declaring it per column would be noise that goes stale
  // the moment someone adds a column.
  const after = snapOf((v, c) => {
    for (const x of v) delete x.label;
    return { variables: v, columns: c };
  });
  const bare = diffSnapshots(snapOf(), after);
  assert.ok(bare.findings.filter((f) => f.kind === 'label').length > 1, 'fixture should lose several labels');
  assert.ok(diffSnapshots(snapOf(), after, { expected: [{ kind: 'label' }] }).ok,
    'one label expectation must cover them all');
});

test('a column-scoped expectation stays scoped to that column', () => {
  const after = snapOf((v, c) => {
    delete v.find((x) => x.name === 'site').label;
    delete v.find((x) => x.name === 'score').label;
    return { variables: v, columns: c };
  });
  const d = diffSnapshots(snapOf(), after, { expected: [{ kind: 'label', column: 'site' }] });
  assert.deepEqual(d.findings.map((f) => f.column), ['score'], 'the other column must still be reported');
});

// =============================================================================
// Projects — the .crosstab bundle
// =============================================================================
//
// The bundle is the only thing here that carries a PROJECT rather than a table: every
// dataset, the codings, the output, the transform history, the name. It is also the
// most expensive thing to lose from, because it is the file a user keeps, hands to a
// collaborator, or restores from after losing a machine. So it gets its own comparison.

const { projectSnapshot, diffProjects } = await import('../scripts/roundtrip-oracle.mjs');

const proj = (over = {}) => projectSnapshot({
  name: 'Study',
  datasets: [{ name: 'wave1', snapshot: snapOf() }],
  records: { codes: [{ name: 'warmth' }], codings: [{ code: 'warmth', quote: 'kind' }] },
  outputs: ['table: Frequencies of site', 'plot: bar'],
  history: ['load wave1', 'recode age'],
  ...over,
});

test('an unchanged project is clean', () => {
  assert.ok(diffProjects(proj(), proj()).ok);
});

test('a renamed project is a finding — it is what the user will look for', () => {
  const d = diffProjects(proj(), proj({ name: 'Untitled project' }));
  assert.deepEqual(kinds(d), ['project-name']);
});

test('a missing dataset is caught, and so is a renamed one', () => {
  assert.ok(kinds(diffProjects(proj(), proj({ datasets: [] }))).includes('datasets'));
  const renamed = diffProjects(proj(), proj({ datasets: [{ name: 'Dataset 1', snapshot: snapOf() }] }));
  assert.ok(kinds(renamed).includes('dataset-name'), 'a bundle that forgets a dataset name says so');
});

test('a loss INSIDE a dataset is reported against that dataset', () => {
  const broken = proj({
    datasets: [{
      name: 'wave1',
      snapshot: snapOf((v, c) => { delete v.find((x) => x.name === 'site').valueLabels; return { variables: v, columns: c }; }),
    }],
  });
  const d = diffProjects(proj(), broken);
  const f = d.findings.find((x) => x.kind === 'value-labels');
  assert.ok(f);
  assert.equal(f.column, 'wave1.site', 'qualified, or two datasets with a `site` are indistinguishable');
});

test('datasets are matched by POSITION, so a reorder is not read as two losses', () => {
  // Matching by name would compare the wrong pair and bury the real finding under a
  // storm of column-lost from a dataset that never had those columns.
  const two = (a, b) => proj({ datasets: [{ name: a, snapshot: snapOf() }, { name: b, snapshot: snapOf() }] });
  const d = diffProjects(two('alpha', 'beta'), two('beta', 'alpha'));
  assert.deepEqual(kinds(d), ['dataset-name', 'dataset-name'], 'two name findings, no phantom column losses');
});

test('lost codings, lost output and lost history are each caught', () => {
  assert.ok(kinds(diffProjects(proj(), proj({ records: { codes: [{ name: 'warmth' }], codings: [] } }))).includes('records'));
  assert.ok(kinds(diffProjects(proj(), proj({ outputs: ['table: Frequencies of site'] }))).includes('outputs'));
  assert.ok(kinds(diffProjects(proj(), proj({ history: ['load wave1'] }))).includes('history'));
});

test('a CHANGED output or history step is caught, not just a missing one', () => {
  // Same count, different content — the case a length check sails past.
  const d = diffProjects(proj(), proj({ history: ['load wave1', 'recode income'] }));
  assert.deepEqual(kinds(d), ['history']);
  assert.match(d.findings[0].detail, /#2/, 'and it says which step');
});

test('the project diff honours declared losses the same way the dataset one does', () => {
  // One rule for both, or the thing deciding whether a run is green drifts apart.
  const d = diffProjects(proj(), proj({ outputs: [] }), { expected: [{ kind: 'outputs' }] });
  assert.ok(d.ok, formatReport('declared', d));
  const stale = diffProjects(proj(), proj(), { expected: [{ kind: 'outputs' }] });
  assert.deepEqual(kinds(stale), ['stale-expectation']);
});
