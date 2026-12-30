/**
 * @file plugins/builtin-spatial/index.js
 * Built-in plugin: **Spatial analysis** — the on-brand analytical wing of GIS
 * (no tile servers, nothing leaves the device). Two tools to start:
 *
 *  - **Spatial autocorrelation (Moran's I / Geary's C, and LISA)** — is a value clustered
 *    geographically, or scattered at random? Builds a k-nearest-neighbour spatial
 *    weights matrix from point coordinates and tests global autocorrelation.
 *  - **Choropleth map** — shade regions by a value. Ships nothing proprietary:
 *    bring your own boundaries as a GeoJSON (counties, districts, countries…) via
 *    the file input, joined to your data by a key column. Rendered server-side in
 *    R (sf + svglite) → SVG, so no map tiles and no data ever leaves the browser.
 *
 * Uses sf + spdep (WebR ships GDAL/GEOS/PROJ in WASM). Interactive tiled maps are
 * deliberately out of scope — they'd require a tile server (network + leaking the
 * user's map view), which fights CrossTab's privacy/offline promise.
 */

/**
 * The host's reporting formatters, from core/plugin-stdlib.js.
 *
 * Read from the sandbox global rather than `app.std` because these are module-scope
 * helpers and `app` exists only inside an invoked function. One implementation, because
 * the local copies had drifted: 32 of `fmtP` in three different spellings of "p < .001".
 */
const { fmtP, rStr, unpackR: flat, cleanSvg } = globalThis.ctStd;

/** @type {import('../../core/loader.js').PluginManifest} */
/**
 * Ink for the MAP, which is data rather than chrome.
 *
 * A region's fill, the hairline between two regions and the colour that says "selected"
 * are not theme decisions: they carry meaning, they have to stay legible against whatever
 * choropleth palette the data brings, and a map that leaves this pane (to Output, to a
 * report) has to keep them. The pane AROUND the map uses tokens; the map itself uses
 * these, named so that "the grey a region is before you colour it" is a decision made
 * once rather than a literal repeated in four rules.
 */
const MAP_INK = Object.freeze({
  region: '#d5dbe2',
  hairline: '#ffffff',
  selected: '#e74c3c',
  warn: '#fef9e7',
  warnText: '#7d6608',
});

export const manifest = {
  id: 'builtin-spatial',
  name: 'Spatial analysis',
  version: '0.1.0',
  apiVersion: '0.1.0',
  category: 'Spatial',
  keywords: ['spatial', 'gis', 'moran', 'geary', 'autocorrelation', 'choropleth', 'map', 'sf', 'spdep', 'geojson', 'lisa',
    'geocode', 'geocoding', 'point in polygon', 'spatial join', 'latitude', 'longitude', 'coordinates', 'region', 'assign regions'],
  howto:
    'GUI: Spatial ▸ Spatial autocorrelation (Moran’s I), Spatial lag regression, or Choropleth map — pick the variables ' +
    '(and a GeoJSON boundary file for the map). You get Moran\'s I / Geary\'s C tests — optionally with local Moran\'s I (LISA) naming the hot and cold spots — a spatial-lag model, or a shaded region map.\n' +
    'Syntax: run builtin-spatial.autocorrelation {"value": "rate", "xcoord": "lon", "ycoord": "lat", "k": 4, "local": "yes"}\n' +
    'Syntax: run builtin-spatial.lagregression {"outcome": "price", "preds": ["rooms", "age"], "xcoord": "lon", "ycoord": "lat", "k": 5}\n' +
    'Syntax: run builtin-spatial.choropleth {"region": "GEOID", "value": "rate", "boundary": "counties.geojson", "keyprop": "GEOID"}\n' +
    '  • value / xcoord / ycoord / k — autocorrelation: the measure, its coordinates, and neighbours k (default 4).\n' +
    '  • local — "no" (default) | "yes": add local Moran\'s I (LISA), which scores every location\n' +
    '    separately and types it High-High / Low-Low / High-Low / Low-High, so you can see WHERE the\n' +
    '    clustering is rather than only whether there is any.\n' +
    '  • outcome / preds — lag regression: the numeric outcome and its predictors (k default 5).\n' +
    '  • region / value / boundary / keyprop — choropleth: region key, value to shade, a GeoJSON file, and its matching property.\n' +
    'GUI: Map layers workspace ▸ Load boundaries… then **Assign regions…** to geocode: given longitude and latitude '
    + 'columns, every case is matched to the region whose shape contains it, and a new dataset is created with a region-id '
    + 'column added. That is the column the choropleth and “Analyse selection” need, and survey data rarely arrives with it. '
    + 'Point-in-polygon, on device, no service and no API key.',
  disciplines: ['Sport Performance Analysis', 'Environmental Studies', 'Public Policy & Administration', 'Sociology', 'Economics', 'Public Health', 'Ethnic Studies'],

  // How-to topics (#192). The index is small and always-resident; the prose lives
  // in howto.md, which ships with the plugin and is read when a topic is opened.
  howtoFile: 'howto.md',
  howtoIndex: [
    {
      id: 'spatial-autocorrelation',
      title: 'Spatial autocorrelation (Moran\'s I)',
      category: 'Spatial',
      keywords: ['moran', 'spatial autocorrelation', 'geary', 'clustering', 'neighbours', 'neighbors', 'coordinates', 'geography', 'spatial', 'lisa', 'local moran', 'hot spot', 'cold spot', 'cluster map'],
      needs: ['builtin-spatial'],
      seeAlso: ['spatial-lag', 'spatial-choropleth', 'inequality-segregation'],
      questions: [
        'Are nearby places alike?',
        'Is this value clustered geographically or scattered?',
      ],
    },
    {
      id: 'spatial-lag',
      title: 'Spatial lag regression',
      category: 'Spatial',
      keywords: ['spatial lag', 'spatial regression', 'neighbours', 'spillover', 'autocorrelation', 'coordinates', 'geography'],
      needs: ['builtin-spatial'],
      seeAlso: ['spatial-autocorrelation', 'regression-linear'],
      questions: [
        'Does a place\'s outcome depend on its neighbours?',
        'How do I run a regression with a spatial lag?',
      ],
    },
    {
      id: 'spatial-choropleth',
      title: 'Choropleth map',
      category: 'Spatial',
      keywords: ['choropleth', 'map', 'geojson', 'boundary', 'shade', 'region', 'geocode', 'assign regions', 'thematic map'],
      needs: ['builtin-spatial'],
      seeAlso: ['spatial-autocorrelation', 'import-data'],
      questions: [
        'How do I shade a map by a value?',
        'What do I need to draw regions on a map?',
      ],
    },
  ],
  rPackages: ['sf', 'spdep', 'spatialreg', 'svglite'],
  // Item collections this plugin owns (#152 Layer 5). Top-level, because a collection is
  // addressed by (owner, collection) with no workspace in the key. Declaring it is what
  // lets the host title it in the sidebar, offer rename, and — critically — COUNT the
  // asset refs, without which deleting a boundary set would leak its geometry bytes.
  // Load-bearing, not documentation: an undeclared collection makes the sweep abstain.
  collections: [{
    id: 'boundarySets',
    label: 'Map layers',
    labelField: 'fileName',
    summaryField: 'featureCount', // shown where a dataset shows its row count (#153)
    // Boundaries are the reusable-across-projects case that motivated all of this: the
    // same districts applied to polling data from different survey companies.
    portable: true,
    sidebar: 'list',
    assetRefs: ['assetId'],
  }],
  workspaces: [
    {
      id: 'spatial-map',
      title: 'Map',
      scope: 'project',
      // Collaboration merge: boundary sets are now item records, which union by id —
      // add-wins across peers for free, and per-FIELD last-writer-wins on a genuine
      // concurrent edit. The geometry itself never merges at all: it is content-addressed
      // asset bytes referenced by id, so two peers loading the same file converge on one
      // asset rather than fighting over polygons. No blob merger applies to this
      // workspace any more.
      verbs: [
        { id: 'load-boundaries', label: 'Load boundaries…', run: 'loadBoundaries', category: 'toolbar', needsFile: { extensions: ['.geojson', '.json'] } },
        { id: 'shade-by-variable', label: 'Shade by variable…', run: 'shadeByVariable', category: 'toolbar' },
        { id: 'geocode-points', label: 'Assign regions…', run: 'geocodePoints', category: 'toolbar' },
        { id: 'filter-to-selection', label: 'Analyse selection…', run: 'filterToSelection', category: 'toolbar' },
        { id: 'clear-boundaries', label: 'Clear', run: 'clearBoundaries', category: 'toolbar' },
        { id: 'export-map', label: 'Export map', run: 'exportMap', category: 'toolbar' },
        { id: 'import-boundaries', label: 'GeoJSON boundaries (.geojson, .json)…', run: 'importBoundaries', category: 'import', needsFile: { extensions: ['.geojson', '.json'] }, group: 'Spatial' },
      ],
    },
    {
      id: 'spatial-link',
      scope: 'dataset',
      tab: false,
      merge: { strategy: 'lww' }, // per-slot dataset↔region link config is atomic → LWW
    },
  ],
  menu: [
    {
      howto: 'spatial-autocorrelation',
      label: 'Spatial autocorrelation (Moran’s I)…',
      run: 'autocorrelation',
      order: 10,
      inputs: [
        { name: 'value', kind: 'variables', label: 'Value to test', hint: 'The measure to check for geographic clustering.', multiple: false, types: ['numeric'], unique: true },
        { name: 'xcoord', kind: 'variables', label: 'X / longitude', hint: 'The east–west coordinate of each case.', multiple: false, types: ['numeric'], unique: true },
        { name: 'ycoord', kind: 'variables', label: 'Y / latitude', hint: 'The north–south coordinate of each case.', multiple: false, types: ['numeric'], unique: true },
        { name: 'k', kind: 'number', label: 'Neighbours (k)', hint: 'How many nearest neighbours define each point’s local area.', default: 4 },
        {
          name: 'local',
          kind: 'choice',
          label: 'Also find WHERE the clustering is',
          hint: 'Moran’s I is one number for the whole map. The local version scores every location, so you can see which places form the clusters.',
          options: [
            { value: 'no', label: 'No — the overall test is enough' },
            { value: 'yes', label: 'Yes — local Moran’s I (LISA)' },
          ],
          default: 'no',
          optional: true,
        },
      ],
    },
    {
      howto: 'spatial-lag',
      label: 'Spatial lag regression…',
      run: 'lagregression',
      order: 15,
      inputs: [
        { name: 'outcome', kind: 'variables', label: 'Outcome', hint: 'The numeric outcome to model.', multiple: false, types: ['numeric'], unique: true },
        { name: 'preds', kind: 'variables', label: 'Predictors', hint: 'The numeric predictors of the outcome.', multiple: true, types: ['numeric'], unique: true },
        { name: 'xcoord', kind: 'variables', label: 'X / longitude', hint: 'The east–west coordinate of each case.', multiple: false, types: ['numeric'], unique: true },
        { name: 'ycoord', kind: 'variables', label: 'Y / latitude', hint: 'The north–south coordinate of each case.', multiple: false, types: ['numeric'], unique: true },
        { name: 'k', kind: 'number', label: 'Neighbours (k)', hint: 'How many nearest neighbours define the spatial weights.', default: 5 },
      ],
    },
    {
      howto: 'spatial-choropleth',
      label: 'Choropleth map…',
      run: 'choropleth',
      order: 20,
      inputs: [
        { name: 'region', kind: 'variables', label: 'Region key (in your data)', hint: 'The column identifying each region (e.g. county FIPS, state code).', multiple: false, unique: true },
        { name: 'value', kind: 'variables', label: 'Value to map', hint: 'The measure to shade each region by (averaged per region).', multiple: false, types: ['numeric'], unique: true },
        { name: 'boundary', kind: 'file', label: 'Boundary map (GeoJSON)', extensions: ['.geojson', '.json'], hint: 'A GeoJSON of region shapes — bring any geography (no map tiles, stays on-device).' },
        { name: 'keyprop', kind: 'text', label: 'Matching property in the map', hint: 'The GeoJSON property that matches your region key (e.g. GEOID).', default: 'GEOID' },
      ],
    },
  ],
};

// --- Spatial autocorrelation -------------------------------------------------

export async function autocorrelation(app, { value, xcoord, ycoord, k, local }) {
  if (!value || !xcoord || !ycoord) {
    await app.results.appendError('Spatial autocorrelation: choose a value and its X and Y coordinates.');
    return;
  }
  const K = Number.isFinite(k) ? Math.max(1, Math.floor(k)) : 4;
  const wantLocal = String(local ?? 'no') === 'yes';
  const rCode = `
    suppressMessages({library(sf); library(spdep)})
    v <- as.numeric(value); x <- as.numeric(xcoord); y <- as.numeric(ycoord)
    ok <- is.finite(v) & is.finite(x) & is.finite(y); v <- v[ok]; x <- x[ok]; y <- y[ok]
    n <- length(v)
    if (n < 5) {
      list(err = sprintf("Need at least 5 located cases (have %d).", n))
    } else {
      k <- min(${K}, n - 1L)
      nb <- knn2nb(knearneigh(cbind(x, y), k = k))
      lw <- nb2listw(nb, style = "W", zero.policy = TRUE)
      mi <- moran.test(v, lw, zero.policy = TRUE)
      gc <- geary.test(v, lw, zero.policy = TRUE)
      ${wantLocal ? `
      # LISA — a local Moran's I per location, and the four-way cluster type every
      # LISA map is read through. The type comes from the value against its own
      # neighbours' average (the spatial lag), both centred: High-High and Low-Low are
      # clusters, High-Low and Low-High are the outliers that a global statistic averages
      # away entirely. Only locations significant at .05 are typed — the rest are "not
      # significant", because labelling a noisy location as a cluster is the whole trap.
      lm_ <- localmoran(v, lw, zero.policy = TRUE)
      .li <- lm_[, 1]
      .lp <- lm_[, ncol(lm_)]
      .z <- as.numeric(scale(v))
      .lagz <- as.numeric(scale(lag.listw(lw, v, zero.policy = TRUE)))
      .sig <- is.finite(.lp) & .lp < 0.05
      .type <- ifelse(!.sig, "Not significant",
               ifelse(.z > 0 & .lagz > 0, "High-High (hot spot)",
               ifelse(.z < 0 & .lagz < 0, "Low-Low (cold spot)",
               ifelse(.z > 0 & .lagz < 0, "High-Low (outlier)", "Low-High (outlier)"))))
      .lvl <- c("High-High (hot spot)", "Low-Low (cold spot)",
                "High-Low (outlier)", "Low-High (outlier)", "Not significant")
      .tab <- table(factor(.type, levels = .lvl))
      ` : ''}
      list(n = n, k = k,
           moranI = mi$estimate[[1]], moranE = mi$estimate[[2]], moranP = mi$p.value,
           gearyC = gc$estimate[[1]], gearyP = gc$p.value, err = ""${wantLocal ? `,
           lisaType = names(.tab), lisaCount = as.integer(.tab),
           lisaSig = sum(.sig, na.rm = TRUE), lisaMin = min(.li, na.rm = TRUE),
           lisaMax = max(.li, na.rm = TRUE)` : ''})
    }`;
  let result;
  try {
    ({ result } = await app.webr.run(rCode));
  } catch (e) {
    await app.results.appendError(`Spatial autocorrelation failed: ${e.message}`);
    return;
  }
  const r = flat(result);
  const err = r.str1('err');
  if (err) {
    await app.results.appendText(err);
    return;
  }
  const I = r.num1('moranI'), E = r.num1('moranE'), mp = r.num1('moranP');
  const C = r.num1('gearyC'), gp = r.num1('gearyP');
  await app.results.appendTable(
    {
      columns: ['Statistic', 'Value', 'Expected (no autocorrelation)', 'p-value'],
      rows: [
        ['Moran’s I', I.toFixed(4), E.toFixed(4), fmtP(mp)],
        ['Geary’s C', C.toFixed(4), '1.0000', fmtP(gp)],
      ],
      rowHeaders: false,
    },
    { caption: `Spatial Autocorrelation — ${r.num1('n')} cases, k = ${r.num1('k')} nearest neighbours` },
  );
  const dir = I > E ? 'positive (similar values cluster together)' : 'negative (neighbours tend to differ — a checkerboard pattern)';
  const sig = mp < 0.05 ? `statistically significant (p = ${fmtP(mp)})` : `not statistically significant (p = ${fmtP(mp)})`;
  await app.results.appendText(
    `**Moran’s I = ${I.toFixed(3)}** indicates ${dir}, ${sig}. Moran’s I runs from −1 to +1 (0 ≈ random); Geary’s C is an inverse complement (≈1 random, <1 positive autocorrelation). Both here use a k-nearest-neighbour spatial weights matrix.`,
  );

  // --- LISA: where the clustering is, as opposed to whether there is any ----------
  if (wantLocal) {
    const types = r.strs('lisaType');
    const counts = r.nums('lisaCount');
    if (types.length) {
      const total = counts.reduce((a, b) => a + b, 0);
      await app.results.appendTable(
        {
          columns: ['Cluster type', 'Locations', '% of located cases'],
          rows: types.map((t, i) => [t, String(Math.round(counts[i])), `${((counts[i] / total) * 100).toFixed(1)}%`]),
          rowHeaders: true,
        },
        {
          caption:
            `Local Moran’s I (LISA) — ${Math.round(r.num1('lisaSig'))} of ${total} locations significant at p < .05 `
            + `(local I from ${r.num1('lisaMin').toFixed(3)} to ${r.num1('lisaMax').toFixed(3)})`,
        },
      );
      await app.results.appendText(
        'Moran’s I above is **one number for the whole map**; LISA scores every location separately, '
        + 'which is what tells you *where*. **High-High** is a high value surrounded by high values — a hot '
        + 'spot — and **Low-Low** its cold counterpart. The two **outlier** types are the cases a global '
        + 'statistic hides completely: a high value marooned among low neighbours contributes to neither '
        + 'clustering nor randomness in the overall figure, but it is often the most interesting place on '
        + 'the map.\n\nLocations are typed only where the local statistic reaches p < .05; everything else is '
        + '"Not significant", because the point of a LISA map is which places are *really* unusual. Treat '
        + 'those p-values as approximate — every location is tested, so some will clear .05 by chance, and '
        + 'LISA is conventionally read as exploratory rather than confirmatory.',
      );
    }
  }
}

// --- Spatial lag regression (SAR) -------------------------------------------

export async function lagregression(app, { outcome, preds, xcoord, ycoord, k }) {
  const nPreds = Array.isArray(preds) ? preds.length : preds ? 1 : 0;
  if (!outcome || !nPreds || !xcoord || !ycoord) {
    await app.results.appendError('Spatial lag regression: choose an outcome, predictor(s), and X/Y coordinates.');
    return;
  }
  const K = Number.isFinite(k) ? Math.max(1, Math.floor(k)) : 5;
  const rCode = `
    suppressMessages({library(sf); library(spdep); library(spatialreg)})
    y <- as.numeric(outcome); P <- as.data.frame(preds); x <- as.numeric(xcoord); yy <- as.numeric(ycoord)
    df <- data.frame(.y = y); for (nm in names(P)) df[[nm]] <- P[[nm]]; df$.x <- x; df$.yy <- yy
    df <- df[stats::complete.cases(df), , drop = FALSE]
    n <- nrow(df)
    if (n < 10) {
      list(err = sprintf("Need at least 10 complete located cases (have %d).", n))
    } else {
      nb <- knn2nb(knearneigh(cbind(df$.x, df$.yy), k = min(${K}, n - 1L)))
      lw <- nb2listw(nb, style = "W", zero.policy = TRUE)
      pn <- setdiff(names(df), c(".y", ".x", ".yy"))
      form <- as.formula(paste(".y ~", paste(sprintf("\`%s\`", pn), collapse = " + ")))
      m <- lagsarlm(form, data = df, listw = lw, zero.policy = TRUE)
      s <- summary(m); co <- s$Coef
      list(terms = rownames(co), est = as.numeric(co[, 1]), se = as.numeric(co[, 2]), p = as.numeric(co[, 4]),
           rho = m$rho, rhoP = s$LR1$p.value, n = n, err = "")
    }`;
  let result;
  try {
    ({ result } = await app.webr.run(rCode));
  } catch (e) {
    await app.results.appendError(`Spatial lag regression failed: ${e.message}`);
    return;
  }
  const r = flat(result);
  const err = r.str1('err');
  if (err) {
    await app.results.appendText(err);
    return;
  }
  const terms = r.strs('terms'), est = r.nums('est'), se = r.nums('se'), p = r.nums('p');
  await app.results.appendTable(
    {
      columns: ['Term', 'Estimate', 'Std. error', 'p-value'],
      rows: terms.map((t, i) => [t.replace(/^`|`$/g, ''), est[i].toFixed(4), se[i].toFixed(4), fmtP(p[i])]),
      rowHeaders: false,
    },
    { caption: `Spatial Lag Regression (SAR) — ${r.num1('n')} cases` },
  );
  const rho = r.num1('rho'), rhoP = r.num1('rhoP');
  await app.results.appendText(
    `**Spatial lag ρ = ${rho.toFixed(3)}** (likelihood-ratio test p = ${fmtP(rhoP)}) — ${rhoP < 0.05 ? 'significant' : 'no significant'} spatial dependence: a case’s outcome ${rho >= 0 ? 'moves with' : 'moves opposite to'} its neighbours’. The coefficients are direct effects; when ρ is significant, total effects also include spillover through the neighbour network.`,
  );
}

// --- Choropleth map ----------------------------------------------------------

export async function choropleth(app, { region, value, boundary, keyprop }) {
  if (!region || !value) {
    await app.results.appendError('Choropleth: choose a region-key column and a value to map.');
    return;
  }
  if (!boundary || !boundary.bytes) {
    await app.results.appendError('Choropleth: choose a boundary GeoJSON file.');
    return;
  }
  const key = (keyprop && String(keyprop).trim()) || 'GEOID';
  const path = '/tmp/ct_boundary.geojson';
  await app.webr.writeFile(path, boundary.bytes);
  const rCode = `
    suppressMessages({library(sf); library(svglite)})
    shp <- st_read(${rStr(path)}, quiet = TRUE)
    key <- ${rStr(key)}
    if (!key %in% names(shp)) {
      list(err = sprintf("The map has no property '%s'. Available: %s", key, paste(head(setdiff(names(shp), attr(shp, "sf_column")), 15), collapse = ", ")))
    } else {
      reg <- trimws(as.character(region)); val <- as.numeric(value)
      dat <- data.frame(.key = reg, .val = val, stringsAsFactors = FALSE)
      dat <- dat[!is.na(dat$.key) & nzchar(dat$.key), , drop = FALSE]
      agg <- aggregate(.val ~ .key, data = dat, FUN = function(z) mean(z, na.rm = TRUE))
      shpkey <- trimws(as.character(shp[[key]]))
      # Try a direct match; if poor, zero-pad the data key to the map key's width
      # (the classic FIPS '6075' vs '06075' trap).
      w <- as.integer(stats::median(nchar(shpkey), na.rm = TRUE))
      matched0 <- sum(agg$.key %in% shpkey)
      padded <- formatC(agg$.key, width = w, flag = "0")
      matched1 <- sum(padded %in% shpkey)
      if (matched1 > matched0) agg$.key <- padded
      shp$.key <- shpkey
      m <- merge(shp, agg, by = ".key", all.x = TRUE)
      nMatched <- sum(!is.na(m$.val)); nRegions <- nrow(shp); nData <- nrow(agg)
      # The colour scale is now drawn by the HOST as a live layer (#204), so R must stop
      # drawing its own key AND hand over exactly what it shaded with. Both the breaks and
      # the palette are computed here, once, and used for the plot and the key — a key
      # built from a second palette call would drift the moment either side changed.
      #
      # Equal-interval breaks rather than sf's default classIntervals: the host has to
      # label the bar, and a classing rule it cannot see is a bar it cannot label
      # honestly. Equal intervals are also the reading a continuous ramp implies.
      nCls <- 7
      vals <- m$.val[!is.na(m$.val)]
      if (length(vals) == 0) {
        list(svg = "", nMatched = 0, nRegions = nRegions, nData = nData,
             err = "No regions matched, so there is nothing to map.")
      } else {
        lo <- min(vals); hi <- max(vals)
        # A single distinct value has no range to divide; widen it so the breaks are
        # strictly increasing and the one class still draws.
        if (!is.finite(lo) || !is.finite(hi) || hi <= lo) { lo <- lo - 0.5; hi <- lo + 1 }
        brks <- seq(lo, hi, length.out = nCls + 1)
        cols <- hcl.colors(nCls, "YlGnBu", rev = TRUE)
        .ct <- svgstring(width = 8, height = 5.5, pointsize = 11)
        plot(m[".val"], main = "", key.pos = NULL, border = "#ffffff", lwd = 0.3,
             breaks = brks, pal = cols)
        dev.off(); svg <- .ct()
        list(svg = svg, nMatched = nMatched, nRegions = nRegions, nData = nData, err = "",
             scaleMin = lo, scaleMax = hi, scaleBreaks = brks, scaleColors = cols)
      }
    }`;
  let result;
  try {
    ({ result } = await app.webr.run(rCode));
  } catch (e) {
    await app.results.appendError(`Choropleth failed: ${e.message}`);
    return;
  }
  const r = flat(result);
  const err = r.str1('err');
  if (err) {
    await app.results.appendError(err);
    return;
  }
  const svg = r.str1('svg');
  if (svg && /<svg[\s>]/i.test(svg)) {
    // The scale as DATA, drawn by the host as a live layer the reader can reword and
    // move (#204). `sf` used to draw this key inside the panel, where it was path data by
    // the time the host saw it — the only figure whose furniture stayed frozen after
    // everything else became editable.
    const breaks = r.nums('scaleBreaks');
    const colors = r.strs('scaleColors');
    await app.results.appendPlot(cleanSvg(svg), {
      title: 'Choropleth map',
      scale: colors.length >= 2 ? {
        min: r.num1('scaleMin'),
        max: r.num1('scaleMax'),
        // The same vectors R shaded with, not a re-derivation — see the R above.
        breaks,
        colors,
        // Named after the variable being mapped, which is what the reader needs to know
        // the bar is measuring. Editable from the panel like any other legend text.
        // The variable being mapped: what the reader needs in order to know what the bar
        // measures. Editable from the panel afterwards, like any other legend text.
        label: String(value),
      } : null,
    });
  }
  const nMatched = r.num1('nMatched'), nRegions = r.num1('nRegions'), nData = r.num1('nData');
  await app.results.appendText(
    `Shaded **${nMatched} of ${nRegions}** regions from **${nData}** data rows.` +
      (nMatched === 0
        ? ' **No regions matched** — check that your region key matches the map’s key format (e.g. county FIPS need leading zeros: `06075`, not `6075`), or pick the right matching property.'
        : nMatched < nData
          ? ' Some data rows didn’t match a region — usually a key-format mismatch (leading zeros) or regions absent from this map.'
          : ''),
  );
}

// --- helpers -----------------------------------------------------------------

// === Spatial workspace tab ===================================================
//
// An interactive boundary-map viewer. The user loads a GeoJSON of region shapes,
// joins it to their data by a key column, shades regions by a numeric variable,
// and selects regions to filter the dataset for analysis.
//
// Each boundary set is stored in its own SLOT (#146) — the slot id is the file
// name. This lets the user manage each set independently (rename, delete, or
// eventually promote to a building block). The workspace is project-scoped
// (scope: 'project' in the manifest), so boundaries are shared across datasets.
//
// Column linkages (dataColumn, shadeColumn, selected) are per-dataset — stored
// in a separate `spatial-link` workspace (scope: 'dataset', tab: false). The
// slot id matches the geometry slot so linkage and geometry pair up by name.

let _ws = null; // module-level workspace state (fresh per iframe mount)

export const workspace = {
  async mount(app, root) {
    el = app.std?.el ?? el; // upgrade the module binding to the host's one helper
    _ws = {
      features: [], regionKeys: [], pathEls: [],
      keyProp: null, dataColumn: null, shadeColumn: null,
      selected: new Set(), fileName: null, activeSetId: null, activeAssetId: null,
      svgEl: null, listEl: null, statusEl: null, root,
      // The layer tree. `sets` is the registry as last read; `collapsed` is which layers
      // the user has folded, held for the session only — it is a view preference, not a
      // finding, and persisting it would mean a write to the log every time someone
      // tidied the sidebar. `selectedCounts` lets a layer that is not on screen still
      // say how many of its regions are picked.
      sets: [], collapsed: new Set(), selectedCounts: new Map(),
      // Held because the tree's click handlers outlive the call that built them, and a
      // layer switch needs the broker. Every other entry point still takes `app` as a
      // parameter; this is the one place a long-lived listener needs it.
      app,
    };

    // The stdlib's tokens and components first, so the plugin's own rules below win at
    // equal specificity (adoptedStyleSheets apply after a <style> in the cascade). This is
    // also what supplies `.ct-split`, which does the stacking, and the two rules that stop
    // iOS zooming the viewport when a control under 16px takes focus.
    app.std?.injectStdlibStyles?.(document);
    // A canary, in the spirit of plugin-host's import-map one: if the base sheet is not
    // there the pane still renders, just wrong — the region rail keeps its desktop width
    // and the stacked list sits in half the pane. That is a layout a maintainer would
    // have to reverse-engineer, so say it instead.
    if (!document.getElementById('ct-stdlib-styles')) {
      try { console.warn('[builtin-spatial] stdlib base sheet absent (app.std=' + (app.std ? 'present' : 'MISSING') + ') - layout will fall back'); } catch {}
    }

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host, * { box-sizing: border-box; }
      /* A column, with .ct-split as the row inside it — the split is what knows how to
         stack itself when the user is in small-screen mode. */
      body { margin: 0; font: 13px/1.4 system-ui, sans-serif; color: var(--ct-text); display: flex; flex-direction: column; height: 100vh; }
      .map-pane { flex: 1; min-width: 0; display: flex; flex-direction: column; border-right: 1px solid var(--ct-line-soft); }
      .map-pane svg { flex: 1; background: var(--ct-panel); cursor: crosshair; }
      .map-pane svg path { stroke: ${MAP_INK.hairline}; stroke-width: 0.5; fill: ${MAP_INK.region}; transition: fill 0.15s; }
      .map-pane svg path:hover { stroke: var(--ct-accent); stroke-width: 1.2; }
      .map-pane svg path.selected { stroke: ${MAP_INK.selected}; stroke-width: 1.5; }
      .status { padding: 6px 10px; border-top: 1px solid var(--ct-line-soft); font-size: 12px; color: var(--ct-muted); }
      .list-pane { width: 220px; display: flex; flex-direction: column; overflow: hidden; }
      .list-header { padding: 8px 10px; border-bottom: 1px solid var(--ct-line-soft); display: flex; gap: 6px; align-items: center; }
      .list-header strong { flex: 1; }
      .list-body { flex: 1; overflow-y: auto; padding: 2px 0; }
      /* The left padding is the tree indent: it is what says a region sits UNDER its
         layer heading. It lives here rather than in a second rule because 'padding' is a
         shorthand, and any later rule setting it would reset the indent without
         mentioning it — which is exactly what the small-screen block below used to do. */
      .region-row { display: flex; align-items: center; gap: 6px; padding: 2px 10px 2px 26px; cursor: pointer; }
      .region-row:hover { background: var(--ct-accent-wash); }
      .region-row input { margin: 0; }
      .swatch { width: 12px; height: 12px; border-radius: 2px; border: 1px solid var(--ct-line); flex: none; }
      .map-pane.unlinked svg { opacity: 0.35; }
      .map-pane.unlinked .status { background: ${MAP_INK.warn}; color: ${MAP_INK.warnText}; }
      .empty { padding: 20px; text-align: center; color: var(--ct-muted); }
      /* A layer row is a button so it is reachable by Tab and answers Enter and Space
         without this pane re-implementing either. */
      .layer-row { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 10px;
        font: inherit; text-align: left; background: var(--ct-panel); border: 0;
        border-bottom: 1px solid var(--ct-line-soft); cursor: pointer; color: inherit; }
      .layer-row:hover { background: var(--ct-accent-wash); }
      .layer-row.is-active { background: var(--ct-accent-wash); }
      .layer-row.is-active .layer-name { font-weight: 600; }
      .layer-row:focus-visible { outline: 2px solid var(--ct-accent); outline-offset: -2px; }
      .twisty { flex: none; width: 10px; color: var(--ct-muted); }
      .layer-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .layer-count { flex: none; font-size: 11px; color: var(--ct-muted); font-variant-numeric: tabular-nums; }
      /* (The region indent is on .region-row itself, above.) */

      /* ---- Layout ------------------------------------------------------------------
         These duplicate .ct-split from the stdlib's BASE_CSS ON PURPOSE, under this
         plugin's own class name.

         BASE_CSS arrives through app.std?.injectStdlibStyles?.(document) — an optional
         chain, because a pane must not die when a convenience library is missing. That is
         right for a token or a button style, where the failure is cosmetic. It is WRONG
         for layout: when the sheet did not arrive, .ct-split was an unstyled block, the
         region rail kept its 220px desktop width, and the stacked list sat in half the
         pane. A hard dependency dressed as a soft one.

         So the pane owns its layout, the way builtin-caqdas does — and that is why CAQDAS
         never had this failure. The stdlib sheet is still injected, for tokens and for
         .ct-btn; losing it now costs appearance, not usability. */
      .sp-split { display: flex; flex: 1; min-height: 0; }
      .sp-split > * { min-width: 0; }

      /* ---- Small-screen mode -------------------------------------------------------
         Same structural problem CAQDAS had, same cause: 220px of fixed rail beside a
         flexible map leaves the map about 170px on a 390px phone, which is not a map.
         .ct-split stacks the two and neutralises the fixed width; what it cannot decide
         is how tall each one should then be, because that is a question about what the
         pane is FOR. Here the map is the answer, so it gets the room and the region list
         is capped and scrolls inside itself.

         Keyed off the same [data-screen="small"] attribute the host sets on this
         document's root. Never a width media query: the mode is the user's CHOICE, and
         measuring the iframe would override someone who picked the full layout on a
         narrow screen. */
      [data-screen="small"] .sp-split { flex-direction: column; }
      [data-screen="small"] .sp-split > * { width: auto; flex: none; }
      [data-screen="small"] .map-pane {
        /* flex:none comes from .ct-split, so the height has to be stated. The map is why
           this pane exists; below about this it stops being readable. */
        min-height: 45vh;
        border-right: 0;
        border-bottom: 1px solid var(--ct-line-soft);
      }
      [data-screen="small"] .list-pane { max-height: 40vh; }
      /* A region row is the primary gesture here — a checkbox and a label, 20px tall at
         desktop density. Under a thumb that is a miss waiting to happen. */
      [data-screen="small"] .region-row { min-height: 44px; padding: 6px 12px 6px 30px; }
      [data-screen="small"] .region-row input { width: 20px; height: 20px; }
      [data-screen="small"] .list-header { padding: 8px 12px; }
      /* Also stated locally: a 44px target and the 16px that stops iOS zooming on focus
         are accessibility, not decoration, so they must not ride on an optional sheet. */
      [data-screen="small"] .list-header button { font-size: 16px; min-height: 44px; }
      [data-screen="small"] .status { font-size: 14px; padding: 10px; }
      [data-screen="small"] .layer-row { min-height: 44px; font-size: 16px; }
      [data-screen="small"] .layer-count { font-size: 13px; }
    `);
    document.adoptedStyleSheets = [sheet];

    root.innerHTML = '';
    const mapPane = el('div', { class: 'map-pane' });
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 800 500');
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    _ws.svgEl = svg;
    mapPane.append(svg);
    const status = el('div', { class: 'status' });
    status.textContent = 'Load a GeoJSON boundary file to begin.';
    _ws.statusEl = status;
    mapPane.append(status);

    const listPane = el('div', { class: 'list-pane' });
    const listHeader = el('div', { class: 'list-header ct-row' });
    const title = document.createElement('strong');
    title.textContent = 'Regions';
    // `.ct-btn` rather than a local `.sm`: it is the host's button, and it is what the
    // stdlib's small-screen rules reach to give it a 44px target and a 16px label.
    const btnAll = el('button', { class: 'ct-btn', text: 'All' });
    btnAll.type = 'button';
    btnAll.addEventListener('click', () => wsSelectAll(true));
    const btnNone = el('button', { class: 'ct-btn', text: 'None' });
    btnNone.type = 'button';
    btnNone.addEventListener('click', () => wsSelectAll(false));
    listHeader.append(title, btnAll, btnNone);
    const listBody = el('div', { class: 'list-body' });
    _ws.listEl = listBody;
    listPane.append(listHeader, listBody);
    // The split is the reflow: a row at full width, a column in small-screen mode, with
    // the list pane's fixed 220px neutralised. Using the component rather than writing
    // the stacking again is the whole argument for the stdlib shipping components.
    // Both classes: `.sp-split` is this plugin's own and always present, `.ct-split`
    // keeps it participating in the stdlib's component when that sheet IS there.
    const split = el('div', { class: 'sp-split ct-split' });
    split.append(mapPane, listPane);
    root.append(split);

    // Restore from the boundary-set registry (#152).
    const sets = await app.items.list('boundarySets');
    if (sets.length) await wsLoadFromSets(app, sets);
  },

  async onRefresh(app) {
    if (!_ws) return;
    const sets = await app.items.list('boundarySets');
    if (!sets.length) return;
    // Honour the host's selection (#153): clicking a layer in the sidebar switches the
    // map, the same way clicking a dataset switches what an analysis runs against. If
    // the selected layer is already displayed there is nothing to do — a refresh fires
    // for reasons other than selection, and reloading would throw away the current view.
    const selected = await app.selection.get('boundarySets');
    if (selected && selected === _ws.activeSetId) return;
    const wanted = selected ? sets.find((s) => s.id === selected) : null;
    await wsLoadFromSets(app, wanted ? [wanted] : sets);
  },

  async onDatasetChanged(app) {
    const _d = app.debug ? (...a) => console.debug('[spatial]', ...a) : () => {};
    _d('onDatasetChanged — features:', _ws?.features?.length, 'slot:', _ws?.activeSetId);
    if (!_ws?.features.length || !_ws.activeSetId) { _d('early-exit (no features or slot)'); return; }
    const link = await app.state.read('spatial-link', _ws.activeSetId);
    _ws.dataColumn = link?.dataColumn || null;
    _ws.shadeColumn = link?.shadeColumn || null;
    _ws.selected = new Set(link?.selected || []);
    _d('linkage:', link ? `dataCol=${_ws.dataColumn} shadeCol=${_ws.shadeColumn}` : 'null');
    wsRenderList();
    const mapPane = _ws.svgEl?.closest('.map-pane');
    if (_ws.shadeColumn && _ws.dataColumn) {
      _d('branch: shaded');
      mapPane?.classList.remove('unlinked');
      await wsApplyShading(app);
    } else {
      for (const p of _ws.pathEls) p?.setAttribute('fill', '#d5dbe2');
      for (const sw of _ws.listEl.querySelectorAll('.swatch')) sw.style.background = '#d5dbe2';
      const n = _ws.features.length;
      if (_ws.dataColumn) {
        _d('branch: linked (no shading)');
        mapPane?.classList.remove('unlinked');
        _ws.statusEl.textContent = `${_ws.fileName} — ${n} region${n !== 1 ? 's' : ''} (linked to "${_ws.dataColumn}").`;
      } else {
        _d('branch: unlinked');
        mapPane?.classList.add('unlinked');
        _ws.statusEl.textContent = `${_ws.fileName} — ${n} region${n !== 1 ? 's' : ''}. Not linked to this dataset — use "Shade by variable" to link.`;
      }
    }
  },

  async onDeactivate(app) {
    if (!_ws) return;
    await wsSaveState(app);
  },
};

// --- workspace verb functions (run in the workspace iframe) ------------------

export async function loadBoundaries(app, opts) {
  if (!_ws) return { ok: false, message: 'Workspace not mounted.' };
  const file = opts?.__file;
  if (!file) return { ok: false, message: 'No file provided.' };
  let geojson;
  try {
    const text = new TextDecoder().decode(file.bytes);
    geojson = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `Invalid GeoJSON: ${e.message}` };
  }
  // A file load always MINTS a set. Without clearing these, wsApplyBoundaries would see
  // a live activeSetId and update the previously-loaded set in place — renaming it to the
  // new file and never storing the new geometry.
  _ws.activeSetId = null;
  _ws.activeAssetId = null;
  const result = await wsApplyBoundaries(app, geojson, file.name, null, null, { prompt: true });
  if (result?.ok) {
    await wsRefreshLayers(app);
  }
  return result;
}

// --- import verb (runs in the compute iframe, no workspace DOM access) -------

export async function importBoundaries(app, opts) {
  const raw = opts?.file ?? opts?.__file;
  if (!raw) return { ok: false, message: 'No file provided.' };
  let geojson;
  try {
    const bytes = raw.bytes instanceof Uint8Array ? raw.bytes
      : new Uint8Array(await raw.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    geojson = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: `Invalid GeoJSON: ${e.message}` };
  }
  const fc = geojson.type === 'FeatureCollection' ? geojson
    : geojson.type === 'Feature' ? { type: 'FeatureCollection', features: [geojson] }
    : null;
  if (!fc?.features?.length) return { ok: false, message: 'No features found.' };
  const features = fc.features.filter(
    (f) => f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'),
  );
  if (!features.length) return { ok: false, message: 'No Polygon/MultiPolygon features found.' };

  const allProps = new Set();
  for (const f of features) {
    if (f.properties) for (const k of Object.keys(f.properties)) allProps.add(k);
  }
  if (!allProps.size) return { ok: false, message: 'Features have no properties to use as a region key.' };
  const propList = [...allProps].sort();
  const keyItems = propList.map((p) => ({ value: p, label: p }));
  const keyPick = await app.ui.selectFromList({
    title: 'Region key property',
    hint: 'Which property in the GeoJSON identifies each region?',
    items: keyItems, multiple: false,
  });
  if (!keyPick) return { ok: false, message: 'Cancelled.' };
  const keyProp = keyPick[0];

  const colPick = await app.ui.selectVariables({
    title: 'Match to data column',
    hint: `Which column in your data matches the "${keyProp}" property in the map?`,
    multiple: false,
  });
  if (!colPick) return { ok: false, message: 'Cancelled.' };
  const dataColumn = colPick[0];

  const fileName = opts?.name ?? raw.name ?? 'boundaries';
  try {
    const setId = await wsStoreBoundarySet(app, features, keyProp, fileName);
    await app.state.write('spatial-link', {
      dataColumn, shadeColumn: null, selected: [],
    }, null, setId);
  } catch (e) {
    return { ok: false, message: `Failed to save boundaries: ${e.message}` };
  }
  return { ok: true, message: `Loaded ${features.length} boundaries from ${fileName}.`, refresh: 'workspace' };
}

async function wsApplyBoundaries(app, geojson, fileName, presetKeyProp, presetDataCol, { prompt = false } = {}) {
  const fc = geojson.type === 'FeatureCollection' ? geojson
    : geojson.type === 'Feature' ? { type: 'FeatureCollection', features: [geojson] }
    : null;
  if (!fc?.features?.length) return { ok: false, message: 'No features found in the GeoJSON.' };
  const validFeatures = fc.features.filter(
    (f) => f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'),
  );
  if (!validFeatures.length) return { ok: false, message: 'No Polygon/MultiPolygon features found.' };

  const allProps = new Set();
  for (const f of validFeatures) {
    if (f.properties) for (const k of Object.keys(f.properties)) allProps.add(k);
  }
  const propList = [...allProps].sort();
  if (!propList.length) return { ok: false, message: 'Features have no properties to use as a region key.' };

  let keyProp = presetKeyProp || _ws.keyProp;
  if (!keyProp || !allProps.has(keyProp)) {
    const items = propList.map((p) => ({ value: p, label: p }));
    const pick = await app.ui.selectFromList({
      title: 'Region key property',
      hint: 'Which property in the GeoJSON identifies each region?',
      items,
      multiple: false,
    });
    if (!pick) return { ok: false, message: 'Cancelled.' };
    keyProp = pick[0];
  }

  // Data-column linkage: only prompt when explicitly requested (first import).
  // On restore/switch, just use whatever linkage the current dataset has (or none).
  if (prompt) {
    const cols = await app.data.getColumns();
    const colNames = Array.isArray(cols) ? cols.map((c) => c.name) : Object.keys(cols || {});
    if (colNames.length) {
      let dataCol = presetDataCol || _ws.dataColumn;
      if (!dataCol || !colNames.includes(dataCol)) {
        const pick = await app.ui.selectVariables({
          title: 'Match to data column',
          hint: `Which column in your data matches the "${keyProp}" property in the map?`,
          multiple: false,
        });
        if (!pick) return { ok: false, message: 'Cancelled.' };
        dataCol = pick[0];
      }
      _ws.dataColumn = dataCol;
    }
  } else {
    _ws.dataColumn = presetDataCol || null;
  }

  _ws.features = validFeatures;
  _ws.keyProp = keyProp;
  _ws.fileName = fileName;
  _ws.regionKeys = validFeatures.map((f) => String(f.properties?.[keyProp] ?? ''));
  // A set loaded from a FILE has no registry entry yet — create it (which stores the
  // geometry as an asset). A set restored from the registry already has both, and
  // activeSetId was set by the caller.
  if (!_ws.activeSetId) {
    _ws.activeSetId = await wsStoreBoundarySet(app, validFeatures, keyProp, fileName);
    _ws.activeAssetId = (await app.items.list('boundarySets')).find((x) => x.id === _ws.activeSetId)?.fields?.assetId ?? null;
  }

  wsRenderMap();
  wsRenderList();
  await wsSaveState(app);

  const n = validFeatures.length;
  const linkStatus = _ws.dataColumn ? ` (key: ${keyProp}, linked to "${_ws.dataColumn}").` : ` (key: ${keyProp}, not linked to this dataset).`;
  _ws.statusEl.textContent = `${fileName} — ${n} region${n !== 1 ? 's' : ''}${linkStatus}`;
  return { ok: true };
}

export async function shadeByVariable(app) {
  if (!_ws?.features.length) return { ok: false, message: 'Load boundaries first.' };
  if (!_ws.dataColumn) {
    const dcPick = await app.ui.selectVariables({
      title: 'Match to data column',
      hint: `Which column in your data matches the "${_ws.keyProp}" property in the map?`,
      multiple: false,
    });
    if (!dcPick) return { ok: false, message: 'Cancelled.' };
    _ws.dataColumn = dcPick[0];
  }
  const pick = await app.ui.selectVariables({
    title: 'Shade regions by',
    hint: 'Choose a numeric variable — each region is shaded by its mean value.',
    multiple: false,
    types: ['numeric'],
  });
  if (!pick) return { ok: false, message: 'Cancelled.' };
  _ws.shadeColumn = pick[0];
  await wsApplyShading(app);
  await wsSaveLinkage(app);
  return { ok: true };
}

/**
 * Toolbar verb: assign every case to the region its coordinates fall in.
 *
 * The gap this closes: survey and admin data arrives with latitude/longitude and no area code,
 * and every areal tool in this plugin — the choropleth, Moran's I by region, "Analyse
 * selection" — needs a region column that nobody has. Users currently get it from ArcGIS or a
 * QGIS spatial join before they can start.
 *
 * **It writes a new dataset rather than a column.** A plugin's data surface is read-only apart
 * from `data.create`, and deliberately: the data op-log belongs to the host, and a plugin
 * reaching in to add a column would be a mutation with no op behind it. The same rule that made
 * import offer a Swap instead of an in-place replace ([[no-inplace-replace]]) — so this produces
 * a sibling dataset carrying the original columns plus the region, and the original is untouched.
 */
export async function geocodePoints(app) {
  if (!_ws) return { ok: false, message: 'Workspace not mounted.' };
  if (!_ws.features.length) {
    return { ok: false, message: 'Load a boundary set first — “Load boundaries…” in this toolbar.' };
  }
  if (!_ws.keyProp) {
    return { ok: false, message: 'This boundary set has no region-id property chosen, so there is nothing to assign.' };
  }

  const xPick = await app.ui.selectVariables({
    title: 'Longitude (X)',
    hint: 'The east–west coordinate of each case. GeoJSON stores longitude first, so this is the one that matches the map’s X.',
    multiple: false,
    types: ['numeric'],
  });
  if (!xPick?.length) return { ok: false, message: 'Cancelled.' };
  const yPick = await app.ui.selectVariables({
    title: 'Latitude (Y)',
    hint: 'The north–south coordinate of each case.',
    multiple: false,
    types: ['numeric'],
  });
  if (!yPick?.length) return { ok: false, message: 'Cancelled.' };

  const cols = await app.data.getColumns();
  const colNames = Array.isArray(cols) ? cols.map((c) => c.name) : Object.keys(cols || {});
  const colAt = (n) => (Array.isArray(cols) ? cols.find((c) => c.name === n)?.values : cols?.[n]) || [];
  const suggested = uniqueName(_ws.keyProp || 'region', colNames);
  const form = await app.ui.showForm({
    title: 'Region column',
    fields: [{
      name: 'col',
      label: 'Name for the new column',
      type: 'text',
      value: suggested,
      hint: 'Holds each case’s region id, so it can be crosstabbed, aggregated or mapped.',
    }],
  });
  if (!form) return { ok: false, message: 'Cancelled.' };
  const colName = uniqueName(String(form.col || '').trim() || suggested, colNames);

  const xs = colAt(xPick[0]);
  const ys = colAt(yPick[0]);
  if (!xs.length || !ys.length) return { ok: false, message: 'Those coordinate columns hold no values.' };

  const index = buildRegionIndex(_ws.features, _ws.keyProp);
  const res = assignRegions(index, xs, ys);
  if (!res.assigned) {
    // Nothing placed is a failure, not a dataset of empty cells. Say which failure it looks like.
    return {
      ok: false,
      message: res.suspectSwapped
        ? `No case fell inside any region — but they do when the columns are swapped. Try “${yPick[0]}” as longitude and “${xPick[0]}” as latitude.`
        : 'No case fell inside any region. Check that the coordinates and the boundary file use the same coordinate system (this expects plain longitude/latitude).',
    };
  }

  const meta = (await app.data.getVariableMeta()) || [];
  const metaByName = Object.fromEntries(meta.map((m) => [m.name, m]));
  const columns = {};
  // Plain arrays: `getColumns` returns a Float64Array for numeric columns, and every other
  // caller of `data.create` hands it ordinary arrays.
  for (const n of colNames) columns[n] = Array.from(colAt(n), (v) => (typeof v === 'number' && Number.isNaN(v) ? null : v));
  columns[colName] = res.regions;
  const variables = [
    ...colNames.map((n) => metaByName[n] || { name: n }),
    {
      name: colName,
      type: 'string',
      measurementLevel: 'nominal',
      label: `Region (${_ws.fileName || _ws.keyProp})`,
    },
  ];
  await app.data.create({
    name: `${_ws.fileName ? _ws.fileName.replace(/\.[^.]+$/, '') : 'Regions'} + ${colName}`,
    variables,
    columns,
  });

  return { ok: true, message: geocodeMessage(res), refresh: ['dataset', 'output'] };
}

/**
 * What the user is told after a geocode.
 *
 * Every non-zero count is named, because each is a different thing they may need to act on and
 * an unqualified "done" would hide all three: cases with no coordinates (a data problem), cases
 * outside every region (a coverage problem, or swapped columns), and cases inside more than one
 * (an overlapping boundary file, where something was chosen for them). A geocode that reports
 * only its successes is the shape of a silent wrong answer.
 *
 * Exported for unit testing — the verb around it is prompts and a `data.create`, which need a
 * browser, while this rule is the part that can be wrong.
 *
 * @param {ReturnType<typeof assignRegions>} res
 */
export function geocodeMessage(res) {
  const total = res.regions.length;
  const bits = [`Assigned ${res.assigned.toLocaleString()} of ${total.toLocaleString()} cases to a region.`];
  if (res.missing) bits.push(`${res.missing.toLocaleString()} had no coordinates.`);
  if (res.outside) {
    bits.push(`${res.outside.toLocaleString()} fell outside every region${res.suspectSwapped ? ' — they would fall inside if the longitude and latitude columns were swapped' : ''}.`);
  }
  if (res.ambiguous) {
    bits.push(`${res.ambiguous.toLocaleString()} fell inside more than one region (the first in the file was used) — the boundaries overlap.`);
  }
  bits.push('Rows are unchanged; the region column is in a new dataset.');
  return bits.join(' ');
}

/** `name`, or `name_2`, `name_3`… so a geocode never silently overwrites a column.
 * Exported for unit testing. */
export function uniqueName(name, taken) {
  const used = new Set(taken || []);
  if (!used.has(name)) return name;
  for (let i = 2; i < 1000; i += 1) if (!used.has(`${name}_${i}`)) return `${name}_${i}`;
  return `${name}_${Date.now()}`;
}

export async function filterToSelection(app) {
  if (!_ws) return { ok: false, message: 'Workspace not mounted.' };
  if (!_ws.selected.size) return { ok: false, message: 'No regions selected.' };
  const rows = await app.data.getRows();
  const cols = await app.data.getColumns();
  const colNames = Array.isArray(cols) ? cols.map((c) => c.name) : Object.keys(cols || {});
  let dataCol = _ws.dataColumn;
  if (!dataCol || !colNames.includes(dataCol)) {
    const pick = await app.ui.selectVariables({
      title: 'Match to data column',
      hint: 'Which column in your data identifies the region each row belongs to?',
      multiple: false,
    });
    if (!pick) return { ok: false, message: 'Cancelled.' };
    dataCol = pick[0];
    _ws.dataColumn = dataCol;
    await wsSaveLinkage(app);
  }
  if (!colNames.includes(dataCol)) return { ok: false, message: `Column "${dataCol}" not found in data.` };

  const keep = [];
  for (const row of rows || []) {
    const val = String(row[dataCol] ?? '');
    if (_ws.selected.has(val)) keep.push(row);
  }
  if (!keep.length) return { ok: false, message: 'No rows match the selected regions.' };

  // List available analysis plugins and let the user choose what to run, or
  // just create the filtered dataset without running anything.
  const analyses = await app.plugins.list();
  const items = [
    { value: '__create_only__', label: 'Just create filtered dataset' },
    ...analyses.map((a) => ({ value: `${a.pluginId}.${a.run}`, label: `${a.label} (${a.pluginName})` })),
  ];
  const pick = await app.ui.selectFromList({
    title: `Run on ${keep.length} rows (${_ws.selected.size} regions)`,
    hint: 'Choose an analysis to run on the selected rows, or create a filtered dataset.',
    items,
    multiple: false,
  });
  if (!pick) return { ok: false, message: 'Cancelled.' };
  const choice = pick[0];

  // Convert row objects to the columnar { variables, columns } shape data.create expects.
  const colData = {};
  for (const n of colNames) colData[n] = keep.map((r) => r[n] ?? null);
  const meta = (await app.data.getVariableMeta()) || [];
  const metaByName = Object.fromEntries(meta.map((m) => [m.name, m]));
  const vars = colNames.map((n) => metaByName[n] || { name: n });
  await app.data.create({
    name: `Selection (${_ws.selected.size} regions)`,
    variables: vars,
    columns: colData,
  });

  if (choice !== '__create_only__') {
    const result = await app.run.analysis(choice, {});
    if (!result?.ok) {
      return { ok: false, message: result?.error || 'Analysis failed.', refresh: 'dataset' };
    }
    return { ok: true, message: `Ran analysis on ${keep.length} rows from ${_ws.selected.size} regions.`, refresh: ['dataset', 'output'] };
  }

  return { ok: true, message: `Created dataset with ${keep.length} rows from ${_ws.selected.size} regions.`, refresh: 'dataset' };
}

export async function clearBoundaries(app) {
  if (!_ws) return { ok: false, message: 'Workspace not mounted.' };
  _ws.features = []; _ws.regionKeys = []; _ws.pathEls = [];
  _ws.keyProp = null; _ws.dataColumn = null; _ws.shadeColumn = null; _ws.selected.clear();
  _ws.activeSetId = null;
  _ws.svgEl.innerHTML = '';
  _ws.statusEl.textContent = 'Load a GeoJSON boundary file to begin.';
  _ws.sets = [];
  _ws.collapsed.clear();
  _ws.selectedCounts.clear();
  wsRenderList();
  // Remove the registry entries and their linkage. The geometry ASSETS are left alone
  // on purpose: they are content-addressed and may be shared with another set or another
  // project, so they are freed by the reference-counted sweep, never by a direct delete.
  for (const set of await app.items.list('boundarySets')) {
    await app.items.remove('boundarySets', set.id);
    await app.state.write('spatial-link', null, null, set.id);
  }
  return { ok: true };
}

export async function exportMap() {
  if (!_ws?.svgEl) return { ok: false, message: 'No map to export.' };
  if (!_ws.features.length) return { ok: false, message: 'Load boundaries first.' };
  const svgMarkup = _ws.svgEl.outerHTML;
  const full = `<?xml version="1.0" encoding="UTF-8"?>\n${svgMarkup}`;
  const blob = new Blob([full], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (_ws.fileName || 'map').replace(/\.\w+$/, '') + '_map.svg';
  a.click();
  URL.revokeObjectURL(a.href);
  return { ok: true, message: 'Map exported.' };
}

// --- workspace rendering helpers ---------------------------------------------

/**
 * The host's element helper, once mount() has one; this shape until then.
 *
 * A binding rather than a declaration because this sits at module scope, where `app`
 * does not exist — mount() assigns `app.std.el` over it. The signature is the stdlib's
 * either way, so no call site can tell which it got, and a build that fails to serve
 * the stdlib still draws its map.
 */
let el = (tag, opts = {}) => {
  const e = document.createElement(tag);
  if (opts.class) e.className = opts.class;
  if (opts.text != null) e.textContent = String(opts.text);
  return e;
};

function wsRenderMap() {
  const svg = _ws.svgEl;
  svg.innerHTML = '';
  _ws.pathEls = [];
  if (!_ws.features.length) return;

  const { project } = wsProjection(_ws.features, 800, 500);
  for (let i = 0; i < _ws.features.length; i++) {
    const f = _ws.features[i];
    const d = wsGeometryToPath(f.geometry, project);
    if (!d) continue;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    const key = _ws.regionKeys[i];
    path.dataset.key = key;
    if (_ws.selected.has(key)) path.classList.add('selected');
    path.addEventListener('click', () => wsToggleRegion(key));
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    label.textContent = key;
    path.append(label);
    svg.append(path);
    _ws.pathEls[i] = path;
  }
}

/**
 * The sidebar's shape: one node per boundary layer, the active one carrying its regions.
 *
 * Pure, so the rules that are easy to get subtly wrong — which layer is expanded, what a
 * layer says about itself when it is not the one on screen — can be tested without a map,
 * a GeoJSON file or a DOM.
 *
 * **Only the active layer lists regions**, because the map draws one set at a time and a
 * region's swatch is the colour of its drawn path. A collapsed or inactive layer still
 * reports its counts, which is the part a flat list could never show: how many regions a
 * layer has, and how many are selected in a layer you are not currently looking at.
 *
 * Regions sort with `numeric: true` so "Ward 2" precedes "Ward 10" — these are
 * administrative names and half of them end in a number.
 *
 * @param {object} arg
 * @param {Array<{id: string, fields?: object}>} arg.sets the boundarySets registry
 * @param {string|null} arg.activeId
 * @param {string[]} arg.regionKeys the active set's region keys, in feature order
 * @param {Set<string>} arg.selected the active set's selection
 * @param {Set<string>} arg.collapsed layer ids the user has folded away
 * @param {Map<string, number>} [arg.selectedCounts] selected-region counts by set id,
 *   for layers that are not the active one (their selection lives in their own linkage)
 * @returns {Array<{id, name, count, selectedCount, active, expanded,
 *                  regions: Array<{key, idx, checked}>}>}
 */
export function layerTree({
  sets = [], activeId = null, regionKeys = [], selected = new Set(),
  collapsed = new Set(), selectedCounts = new Map(),
}) {
  return (sets ?? []).map((set) => {
    const active = set.id === activeId;
    const expanded = active && !collapsed.has(set.id);
    // A layer's region count comes from the registry record, which is why it can be
    // shown for a layer whose geometry has never been read in this session.
    const count = active
      ? regionKeys.length
      : (Number(set.fields?.featureCount) || 0);
    return {
      id: set.id,
      name: String(set.fields?.fileName || set.id),
      count,
      selectedCount: active ? selected.size : (selectedCounts.get(set.id) ?? 0),
      active,
      expanded,
      regions: expanded
        ? regionKeys
          .map((key, idx) => ({ key, idx, checked: selected.has(key) }))
          .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
        : [],
    };
  });
}

/** What a layer row says about itself beside its name. */
export function layerSummary(node) {
  const n = Number(node?.count) || 0;
  const regions = `${n} region${n === 1 ? '' : 's'}`;
  return node?.selectedCount ? `${regions} · ${node.selectedCount} selected` : regions;
}

function wsRenderList() {
  const list = _ws.listEl;
  list.innerHTML = '';
  const tree = layerTree({
    sets: _ws.sets,
    activeId: _ws.activeSetId,
    regionKeys: _ws.regionKeys,
    selected: _ws.selected,
    collapsed: _ws.collapsed,
    selectedCounts: _ws.selectedCounts,
  });
  if (!tree.length) {
    list.innerHTML = '<div class="empty">No boundary layers loaded.</div>';
    return;
  }
  for (const node of tree) {
    const head = el('button', { class: 'layer-row' });
    head.type = 'button';
    head.dataset.set = node.id;
    if (node.active) head.classList.add('is-active');
    head.setAttribute('aria-expanded', String(node.expanded));
    // The twisty is text rather than an icon font: this pane is sandboxed and ships no
    // assets, and a rotated caret is one more thing to get wrong in small-screen mode.
    const tw = el('span', { class: 'twisty', text: node.expanded ? '\u25be' : '\u25b8' });
    const nm = el('span', { class: 'layer-name', text: node.name });
    const ct = el('span', { class: 'layer-count', text: layerSummary(node) });
    head.append(tw, nm, ct);
    head.addEventListener('click', () => { void wsToggleLayer(node.id); });
    list.append(head);

    for (const r of node.regions) {
      const row = el('label', { class: 'region-row' });
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = r.checked;
      cb.addEventListener('change', () => wsToggleRegion(r.key));
      const swatch = el('span', { class: 'swatch' });
      swatch.style.background = _ws.pathEls[r.idx]?.getAttribute('fill') || '#d5dbe2';
      swatch.dataset.idx = r.idx;
      const lbl = document.createElement('span');
      lbl.textContent = r.key;
      row.append(cb, swatch, lbl);
      row.dataset.key = r.key;
      list.append(row);
    }
  }
}

/**
 * Clicking a layer: fold the active one away, or switch to another.
 *
 * Switching rather than merely expanding, because the map draws one layer at a time —
 * see {@link layerTree}. A layer that is already active just folds, so the region list
 * can be got out of the way without losing the map.
 */
async function wsToggleLayer(setId) {
  if (!_ws) return;
  if (setId === _ws.activeSetId) {
    if (_ws.collapsed.has(setId)) _ws.collapsed.delete(setId);
    else _ws.collapsed.add(setId);
    wsRenderList();
    return;
  }
  _ws.collapsed.delete(setId);
  await wsSwitchSet(_ws.app, setId);
}

/**
 * Make a boundary set the one on screen.
 *
 * The one path for switching. The sidebar's old link strip had its own copy that re-read
 * the geometry and called `wsApplyBoundaries` directly — and left out the `_ws.selected`
 * restore that {@link wsLoadFromSets} does, so arriving at a set by clicking its link
 * silently dropped the regions you had picked there, while arriving any other way kept
 * them.
 */
async function wsSwitchSet(app, setId) {
  const set = (_ws.sets ?? []).find((x) => x.id === setId);
  if (!set || !app) return;
  const features = await wsReadGeometry(app, set.fields?.assetId);
  if (!features) {
    // A peer can hold the registry record before the asset has synced. Say so rather
    // than leaving the previous layer on screen with another layer's name lit.
    _ws.statusEl.textContent = `${set.fields?.fileName || set.id} — the boundary file has not arrived in this project yet.`;
    return;
  }
  const link = await app.state.read('spatial-link', setId);
  _ws.selected = new Set(link?.selected || []);
  _ws.shadeColumn = link?.shadeColumn || null;
  _ws.activeSetId = setId;
  _ws.activeAssetId = set.fields?.assetId ?? null;
  await wsApplyBoundaries(
    app,
    { type: 'FeatureCollection', features },
    set.fields?.fileName || setId,
    set.fields?.keyProp,
    link?.dataColumn,
  );
}

/**
 * Re-read the layer registry and redraw the tree.
 *
 * One call for "the set of layers may have changed", so no caller has to remember that
 * the counts come from somewhere other than the registry.
 */
async function wsRefreshLayers(app, sets = null) {
  if (!_ws) return;
  _ws.sets = sets ?? await app.items.list('boundarySets');
  await wsLoadSelectedCounts(app);
  wsRenderList();
}

/**
 * How many regions each layer has selected — read from each set's own linkage blob.
 *
 * The active layer's selection is in memory; every other layer's is on disk, and without
 * this a collapsed layer could not say that three of its regions are picked. Few sets and
 * a tiny blob each, so this is cheap enough to do whenever the registry changes.
 */
async function wsLoadSelectedCounts(app) {
  if (!_ws) return;
  const counts = new Map();
  for (const set of _ws.sets ?? []) {
    if (set.id === _ws.activeSetId) continue;
    try {
      const link = await app.state.read('spatial-link', set.id);
      const n = Array.isArray(link?.selected) ? link.selected.length : 0;
      if (n) counts.set(set.id, n);
    } catch { /* a layer that cannot report its selection simply reports none */ }
  }
  _ws.selectedCounts = counts;
}

function wsToggleRegion(key) {
  if (_ws.selected.has(key)) _ws.selected.delete(key);
  else _ws.selected.add(key);
  for (let i = 0; i < _ws.regionKeys.length; i++) {
    if (_ws.regionKeys[i] !== key) continue;
    _ws.pathEls[i]?.classList.toggle('selected', _ws.selected.has(key));
  }
  const row = _ws.listEl.querySelector(`[data-key="${CSS.escape(key)}"]`);
  const cb = row?.querySelector('input');
  if (cb) cb.checked = _ws.selected.has(key);
}

function wsSelectAll(on) {
  if (on) _ws.regionKeys.forEach((k) => _ws.selected.add(k));
  else _ws.selected.clear();
  for (let i = 0; i < _ws.pathEls.length; i++) {
    _ws.pathEls[i]?.classList.toggle('selected', on);
  }
  for (const cb of _ws.listEl.querySelectorAll('input[type="checkbox"]')) {
    cb.checked = on;
  }
}

async function wsApplyShading(app) {
  if (!_ws?.features.length || !_ws.shadeColumn || !_ws.dataColumn) return;
  let rows, cols;
  try {
    rows = await app.data.getRows();
    cols = await app.data.getColumns();
  } catch { return; }
  const colNames = Array.isArray(cols) ? cols.map((c) => c.name) : Object.keys(cols || {});
  if (!colNames.includes(_ws.dataColumn) || !colNames.includes(_ws.shadeColumn)) return;

  const regionSums = new Map();
  const regionCounts = new Map();
  for (const row of rows || []) {
    const rk = String(row[_ws.dataColumn] ?? '');
    const v = Number(row[_ws.shadeColumn]);
    if (!rk || !Number.isFinite(v)) continue;
    regionSums.set(rk, (regionSums.get(rk) || 0) + v);
    regionCounts.set(rk, (regionCounts.get(rk) || 0) + 1);
  }
  const means = new Map();
  let lo = Infinity, hi = -Infinity;
  for (const [k, s] of regionSums) {
    const m = s / regionCounts.get(k);
    means.set(k, m);
    if (m < lo) lo = m;
    if (m > hi) hi = m;
  }
  const range = hi - lo || 1;
  const COLORS = ['#f7fbff', '#deebf7', '#c6dbef', '#9ecae1', '#6baed6', '#4292c6', '#2171b5', '#084594'];
  for (let i = 0; i < _ws.regionKeys.length; i++) {
    const m = means.get(_ws.regionKeys[i]);
    let fill = '#d5dbe2';
    if (m != null) {
      const t = (m - lo) / range;
      fill = COLORS[Math.min(Math.floor(t * COLORS.length), COLORS.length - 1)];
    }
    _ws.pathEls[i]?.setAttribute('fill', fill);
  }
  // Update swatches in the list
  for (const sw of _ws.listEl.querySelectorAll('.swatch')) {
    const idx = Number(sw.dataset.idx);
    sw.style.background = _ws.pathEls[idx]?.getAttribute('fill') || '#d5dbe2';
  }
  _ws.statusEl.textContent =
    `${_ws.fileName} — shaded by ${_ws.shadeColumn} (${means.size} matched of ${_ws.regionKeys.length} regions).`;
}

/** Read a boundary set's geometry from the asset store. The bytes live OUTSIDE the op
 * log (#152 Layer 5) — inlining a multi-megabyte FeatureCollection in a `setWorkspace`
 * payload meant every project.json, every bundle and every re-save carried a fresh copy
 * of it. Returns null when the asset is absent (a peer may hold the ref before the file
 * arrives). */
async function wsReadGeometry(app, assetRef) {
  if (!assetRef) return null;
  try {
    const blob = await app.assets.load(assetRef);
    if (!blob) return null;
    const fc = JSON.parse(await blob.text());
    const features = Array.isArray(fc?.features) ? fc.features : null;
    return features?.length ? features : null;
  } catch {
    return null;
  }
}

/** Store geometry as an asset and register the set as an item record. Returns the record
 * id, which also keys the set's per-dataset linkage blob. */
async function wsStoreBoundarySet(app, features, keyProp, fileName) {
  const bytes = new TextEncoder().encode(JSON.stringify({ type: 'FeatureCollection', features }));
  const { ref } = await app.assets.put(new Blob([bytes], { type: 'application/geo+json' }), {
    name: fileName,
    type: 'application/geo+json',
  });
  const setId = await app.items.put('boundarySets', null, {
    fileName, keyProp, assetId: ref, featureCount: features.length,
  });
  return setId;
}

/**
 * Show one of the project's boundary sets on mount or refresh.
 *
 * All this holds is the RULE — the most recently added set is the one to show — because
 * everything after that is {@link wsSwitchSet}. Keeping its own copy of the loading was
 * how the old link strip came to be missing the `_ws.selected` restore: two bodies that
 * were the same when written and then were not.
 */
async function wsLoadFromSets(app, sets) {
  if (!sets.length) return;
  // Before the switch, because `wsSwitchSet` looks the set up in here.
  _ws.sets = sets;
  await wsSwitchSet(app, sets[sets.length - 1].id);
  await wsRefreshLayers(app, sets);
}

/** Persist the registry entry + linkage. Geometry is deliberately NOT written here: it
 * is immutable content-addressed bytes stored once when the set is loaded, so re-saving
 * on every pan/select would have been the log bloat this layer exists to remove. */
async function wsSaveState(app) {
  if (!_ws.activeSetId) return;
  await app.items.put('boundarySets', _ws.activeSetId, {
    fileName: _ws.fileName,
    keyProp: _ws.keyProp,
    featureCount: _ws.features.length,
    ...(_ws.activeAssetId ? { assetId: _ws.activeAssetId } : {}),
  });
  await wsSaveLinkage(app);
}

async function wsSaveLinkage(app) {
  if (!_ws.activeSetId) return;
  await app.state.write('spatial-link', {
    dataColumn: _ws.dataColumn,
    shadeColumn: _ws.shadeColumn,
    selected: [..._ws.selected],
  }, null, _ws.activeSetId);
}

// --- GeoJSON → SVG projection ------------------------------------------------

function wsProjection(features, width, height) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const visit = (coords) => {
    if (typeof coords[0] === 'number') {
      if (coords[0] < minX) minX = coords[0];
      if (coords[0] > maxX) maxX = coords[0];
      if (coords[1] < minY) minY = coords[1];
      if (coords[1] > maxY) maxY = coords[1];
    } else { for (const c of coords) visit(c); }
  };
  for (const f of features) visit(f.geometry.coordinates);
  const pad = 20, w = width - 2 * pad, h = height - 2 * pad;
  const scale = Math.min(w / ((maxX - minX) || 1), h / ((maxY - minY) || 1));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  return {
    project: ([lon, lat]) => [
      pad + w / 2 + (lon - cx) * scale,
      pad + h / 2 - (lat - cy) * scale,
    ],
  };
}

function wsGeometryToPath(geom, project) {
  const ring = (coords) =>
    coords.map(([lon, lat], i) => {
      const [x, y] = project([lon, lat]);
      return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join('') + 'Z';
  if (geom.type === 'Polygon') return geom.coordinates.map(ring).join('');
  if (geom.type === 'MultiPolygon') return geom.coordinates.flatMap((p) => p.map(ring)).join('');
  return '';
}

// --- point-in-polygon geocoding ----------------------------------------------
//
// Given boundaries already loaded in the workspace and a dataset with longitude/latitude
// columns, work out which region each case falls in. The everyday need behind it: survey or
// admin data arrives with coordinates and no area codes, and every areal analysis in this
// plugin — choropleth, Moran's I by region, "analyse selection" — needs a region column that
// nobody has.
//
// ## Hand-rolled rather than Turf
//
// The TODO said "pure JS via Turf.js". Even-odd ray casting with holes and multipolygons is
// about forty lines, and a dependency here is not forty lines: a plugin runs in a sandboxed
// opaque-origin iframe, so an external import means a CSP allowance, an entry in core/assets.js,
// a runtime host for the offline cache, and a line in the air-gap vendor script — carried
// forever, for arithmetic that fits on a screen and can be tested exhaustively. Same test the
// owner applied to vendoring and to hand-rolling statistics: judge a dependency by what
// maintaining it costs.
//
// ## What the geometry does and does not claim
//
// Coordinates are treated as planar. That is correct for point-in-polygon on data of the scale
// this is for (a country, a state, a city) and wrong across the antimeridian or at a pole,
// where a ring's coordinates wrap. Those are not silently handled: a polygon crossing the
// antimeridian has coordinates outside [-180, 180] or a bbox spanning the globe, and the caller
// reports what it could not place rather than guessing.

/**
 * Is `(x, y)` inside this ring? Even-odd ray casting.
 *
 * The comparison `(yi > y) !== (yj > y)` is half-open by construction, and that is the property
 * that matters for geocoding rather than an implementation detail: a case sitting exactly on the
 * border between two counties is counted by **exactly one** of them. The naive `>=` form counts
 * it in both, which would put the same respondent in two regions and inflate both.
 *
 * @param {number} x @param {number} y @param {Array<[number, number]>} ring
 */
export function pointInRing(x, y, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    if (!a || !b) continue;
    const xi = a[0];
    const yi = a[1];
    const xj = b[0];
    const yj = b[1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Inside the outer ring and not inside any hole — GeoJSON's ring convention, where rings after
 * the first are interior. Getting this wrong is not a rounding error: it would place every case
 * in an enclave (Lesotho inside South Africa, a lake inside a county) in the surrounding region.
 *
 * @param {number} x @param {number} y @param {Array<Array<[number, number]>>} rings
 */
export function pointInPolygonRings(x, y, rings) {
  if (!Array.isArray(rings) || !rings.length) return false;
  if (!pointInRing(x, y, rings[0])) return false;
  for (let i = 1; i < rings.length; i += 1) if (pointInRing(x, y, rings[i])) return false;
  return true;
}

/** Inside a GeoJSON Polygon or MultiPolygon. Any other geometry type has no interior. */
export function pointInGeometry(x, y, geom) {
  if (!geom) return false;
  if (geom.type === 'Polygon') return pointInPolygonRings(x, y, geom.coordinates);
  if (geom.type === 'MultiPolygon') {
    return (geom.coordinates || []).some((rings) => pointInPolygonRings(x, y, rings));
  }
  return false;
}

/** Bounding box of a Polygon/MultiPolygon as `[minX, minY, maxX, maxY]`, or null. */
export function geometryBbox(geom) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const walk = (node) => {
    if (!Array.isArray(node)) return;
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      if (node[0] < minX) minX = node[0];
      if (node[0] > maxX) maxX = node[0];
      if (node[1] < minY) minY = node[1];
      if (node[1] > maxY) maxY = node[1];
      return;
    }
    for (const child of node) walk(child);
  };
  if (geom?.type === 'Polygon' || geom?.type === 'MultiPolygon') walk(geom.coordinates);
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

/**
 * A grid index over the features' bounding boxes.
 *
 * Without one this is O(points × regions × vertices): 10,000 respondents against 3,000 census
 * tracts is tens of millions of ring walks, which is the difference between "instant" and "the
 * tab is frozen". With it, a point tests only the few regions whose bbox shares its cell.
 *
 * @param {Array<object>} features GeoJSON features
 * @param {string} keyProp the property holding each region's id
 * @returns {{cells: Map<string, number[]>, size: number, bbox: number[]|null,
 *            keys: Array<string>, geoms: Array<object>, boxes: Array<number[]|null>}}
 */
export function buildRegionIndex(features, keyProp) {
  const list = Array.isArray(features) ? features : [];
  const geoms = [];
  const keys = [];
  const boxes = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of list) {
    const box = geometryBbox(f?.geometry);
    geoms.push(f?.geometry ?? null);
    const raw = keyProp ? f?.properties?.[keyProp] : null;
    keys.push(raw == null ? '' : String(raw));
    boxes.push(box);
    if (!box) continue;
    if (box[0] < minX) minX = box[0];
    if (box[1] < minY) minY = box[1];
    if (box[2] > maxX) maxX = box[2];
    if (box[3] > maxY) maxY = box[3];
  }
  const bbox = Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
  // Roughly one cell per region, capped: a finer grid costs memory for no gain once cells hold
  // one polygon each, and a coarser one degenerates to a linear scan.
  const size = Math.max(1, Math.min(64, Math.ceil(Math.sqrt(geoms.length || 1))));
  const cells = new Map();
  const index = { cells, size, bbox, keys, geoms, boxes };
  if (!bbox) return index;
  for (let i = 0; i < boxes.length; i += 1) {
    const box = boxes[i];
    if (!box) continue;
    const [c0, r0] = cellOf(index, box[0], box[1]);
    const [c1, r1] = cellOf(index, box[2], box[3]);
    for (let c = c0; c <= c1; c += 1) {
      for (let r = r0; r <= r1; r += 1) {
        const k = `${c}:${r}`;
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(i);
      }
    }
  }
  return index;
}

/** Grid cell containing a coordinate, clamped to the grid. */
function cellOf(index, x, y) {
  const [minX, minY, maxX, maxY] = index.bbox;
  const w = maxX - minX || 1;
  const h = maxY - minY || 1;
  const c = Math.min(index.size - 1, Math.max(0, Math.floor(((x - minX) / w) * index.size)));
  const r = Math.min(index.size - 1, Math.max(0, Math.floor(((y - minY) / h) * index.size)));
  return [c, r];
}

/**
 * Which region each point falls in.
 *
 * Reports rather than decides, which is the whole shape of this function:
 *
 *  - **`missing`** — the case had no usable coordinates. Not the same as falling outside every
 *    region, and lumping the two together would hide a column of empty cells.
 *  - **`outside`** — real coordinates, no region contains them. Legitimate (a respondent
 *    outside the boundary file's coverage) and also what a swapped lat/long column looks like,
 *    hence `suspectSwapped`.
 *  - **`ambiguous`** — more than one region contains the point, because boundary files overlap
 *    more often than they should. The first match in file order wins, and the count is
 *    surfaced so the user knows a choice was made for them.
 *
 * @param {ReturnType<typeof buildRegionIndex>} index
 * @param {ArrayLike<number>} xs longitudes
 * @param {ArrayLike<number>} ys latitudes
 * @returns {{regions: Array<string|null>, assigned: number, missing: number, outside: number,
 *            ambiguous: number, suspectSwapped: boolean}}
 */
export function assignRegions(index, xs, ys) {
  const n = Math.min(xs?.length ?? 0, ys?.length ?? 0);
  const regions = new Array(n).fill(null);
  let assigned = 0;
  let missing = 0;
  let outside = 0;
  let ambiguous = 0;
  const outsideAt = [];
  for (let i = 0; i < n; i += 1) {
    const x = coord(xs[i]);
    const y = coord(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) { missing += 1; continue; }
    const hits = regionsAt(index, x, y);
    if (!hits.length) {
      outside += 1;
      if (outsideAt.length < 200) outsideAt.push(i); // a sample is enough to test the swap
      continue;
    }
    if (hits.length > 1) ambiguous += 1;
    regions[i] = index.keys[hits[0]];
    assigned += 1;
  }
  // A swapped pair of columns is the single most common way this goes wrong, and it looks
  // exactly like "my boundary file does not cover these cases". Re-test a sample the other way
  // round; if that places most of them, say so rather than handing back an empty column.
  let suspectSwapped = false;
  // Only when the columns as given are placing almost NOTHING, and the other way round places
  // most of it. A looser rule cries wolf on a file that genuinely does not cover every case:
  // half in, half out, and the out half happening to land somewhere when flipped is not evidence.
  if (outside > 0 && assigned / (assigned + outside) < 0.1) {
    let swapped = 0;
    for (const i of outsideAt) {
      if (regionsAt(index, coord(ys[i]), coord(xs[i])).length) swapped += 1;
    }
    suspectSwapped = outsideAt.length > 0 && swapped / outsideAt.length > 0.7;
  }
  return { regions, assigned, missing, outside, ambiguous, suspectSwapped };
}

/**
 * A coordinate, or NaN when there isn't one.
 *
 * `Number()` alone will not do, and the difference is a wrong answer rather than an error:
 * `Number(null)` is **0**, so a case with a missing coordinate would be geocoded to whichever
 * region contains the point (0, 0) — off the coast of Africa for lon/lat data, or a real region
 * in a projected file. `Number('')` and `Number(' ')` are 0 too, and `Number(true)` is 1. The
 * app's own numeric columns arrive as NaN for missing, so this only bites through a string
 * column or a caller passing plain arrays; both are easy to reach and neither should silently
 * place a case somewhere.
 */
function coord(v) {
  if (v == null || typeof v === 'boolean') return NaN;
  if (typeof v === 'string' && v.trim() === '') return NaN;
  return Number(v);
}

/** Every region containing a point, in file order. Exported for the ambiguity tests. */
export function regionsAt(index, x, y) {
  const out = [];
  if (!index?.bbox || !Number.isFinite(x) || !Number.isFinite(y)) return out;
  const [minX, minY, maxX, maxY] = index.bbox;
  if (x < minX || x > maxX || y < minY || y > maxY) return out;
  const [c, r] = cellOf(index, x, y);
  for (const i of index.cells.get(`${c}:${r}`) || []) {
    const box = index.boxes[i];
    if (!box || x < box[0] || x > box[2] || y < box[1] || y > box[3]) continue;
    if (pointInGeometry(x, y, index.geoms[i])) out.push(i);
  }
  // Cell membership is by bbox, so the candidates within a cell are already in file order.
  return out;
}
