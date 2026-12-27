# Reference values for the changepoint plugin (#220), from desktop R.
#
# CrossTab WRAPS strucchange and segmented rather than reimplementing them, so the rule
# in CLAUDE.md is exact agreement: same data, same seed, bit-identical output. Anything
# that differs is either a bug in the wrapper or a version difference that has to be
# named rather than shrugged at.
#
#   desktop: strucchange 1.6.0, segmented 2.3.0
#   WebR:    strucchange 1.6-0, segmented 2.2-2  (R 4.6.0, same as desktop)
#
# Run:  Rscript spike/validate-changepoint-R.R
# The numbers it prints are pasted into test/changepoint-reference.test.mjs.

.libPaths(c(Sys.getenv("R_LIBS_USER"), .libPaths()))
suppressMessages(library(strucchange))
suppressMessages(library(segmented))

cat("strucchange", as.character(packageVersion("strucchange")), "\n")
cat("segmented  ", as.character(packageVersion("segmented")), "\n\n")

# ---------------------------------------------------------------------------
# The fixture: a deliberate slope change at x = 40, with fixed-seed noise.
#
# Built to look like the thing this exists for — an event RATE over match time that
# picks up partway through — rather than a textbook series. 90 points, one per minute.
# ---------------------------------------------------------------------------
set.seed(42)
n  <- 90
x  <- 1:n
mu <- ifelse(x <= 40, 2 + 0.05 * x, 2 + 0.05 * 40 + 0.35 * (x - 40))
y  <- mu + rnorm(n, sd = 1.2)

cat("## fixture\n")
cat("y <- c(", paste(sprintf("%.6f", y), collapse = ", "), ")\n\n", sep = "")

# ---------------------------------------------------------------------------
# 1. strucchange — IS there a break, and where?
#
# supF (Andrews' sup-Wald) is the part that makes "significantly" an honest word: it
# accounts for having searched every candidate point, which an F test at the winning
# split does not. Reporting the latter is the classic way to find a break in noise.
# ---------------------------------------------------------------------------
fs <- Fstats(y ~ x)
sc <- sctest(fs, type = "supF")
cat("## supF\n")
cat("statistic:", sprintf("%.6f", as.numeric(sc$statistic)), "\n")
cat("p.value  :", sprintf("%.6f", as.numeric(sc$p.value)), "\n\n")

bp <- breakpoints(y ~ x, h = 0.15)
cat("## breakpoints (BIC-chosen)\n")
cat("optimal m:", length(bp$breakpoints), "\n")
cat("indices  :", paste(bp$breakpoints, collapse = ", "), "\n")
ci_bp <- confint(bp)
cat("confint  :", paste(apply(ci_bp$confint, 1, paste, collapse = "|"), collapse = "  "), "\n")
bs <- summary(bp)
cat("BIC by m :", paste(sprintf("%.4f", bs$RSS["BIC", ]), collapse = ", "), "\n\n")

# Coefficients of the fitted piecewise model, which is what a reader acts on.
cf <- coef(bp)
cat("## segment coefficients (intercept, slope) per segment\n")
for (i in seq_len(nrow(cf))) {
  cat(sprintf("seg%d: %.6f  %.6f\n", i, cf[i, 1], cf[i, 2]))
}
cat("\n")

# ---------------------------------------------------------------------------
# 2. segmented — a CONTINUOUS piecewise fit, which is the right model when the
#    series cannot jump (a cumulative count, a rate that ramps).
#
# Davies' test asks whether the difference in slopes is non-zero, again allowing for
# the breakpoint having been searched for.
# ---------------------------------------------------------------------------
lin <- lm(y ~ x)
set.seed(42)
sg <- segmented(lin, seg.Z = ~x, psi = list(x = 45))
cat("## segmented\n")
cat("psi      :", sprintf("%.6f", sg$psi[, "Est."]), "\n")
cat("psi SE   :", sprintf("%.6f", sg$psi[, "St.Err"]), "\n")
sl <- slope(sg)$x
cat("slope1   :", sprintf("%.6f", sl[1, "Est."]), "\n")
cat("slope2   :", sprintf("%.6f", sl[2, "Est."]), "\n")
cat("slope1 CI:", sprintf("%.6f %.6f", sl[1, "CI(95%).l"], sl[1, "CI(95%).u"]), "\n")
cat("slope2 CI:", sprintf("%.6f %.6f", sl[2, "CI(95%).l"], sl[2, "CI(95%).u"]), "\n")
cat("R2       :", sprintf("%.6f", summary(sg)$r.squared), "\n")

dv <- davies.test(lin, seg.Z = ~x)
cat("davies p :", sprintf("%.6f", dv$p.value), "\n")
cat("davies st:", sprintf("%.6f", as.numeric(dv$statistic)), "\n\n")

# ---------------------------------------------------------------------------
# 3. NEGATIVE CONTROL — a series with NO break.
#
# Without this the whole thing is untested: a detector that always fires looks
# identical to one that works, on data that always has a break in it.
# ---------------------------------------------------------------------------
set.seed(7)
y0 <- 2 + 0.05 * x + rnorm(n, sd = 1.2)
cat("## NEGATIVE CONTROL: straight line, same noise\n")
cat("y0 <- c(", paste(sprintf("%.6f", y0), collapse = ", "), ")\n", sep = "")
fs0 <- Fstats(y0 ~ x)
sc0 <- sctest(fs0, type = "supF")
cat("supF stat:", sprintf("%.6f", as.numeric(sc0$statistic)), "\n")
cat("supF p   :", sprintf("%.6f", as.numeric(sc0$p.value)), "\n")
bp0 <- breakpoints(y0 ~ x, h = 0.15)
cat("optimal m:", if (is.na(bp0$breakpoints[1])) 0 else length(bp0$breakpoints), "\n")
dv0 <- davies.test(lm(y0 ~ x), seg.Z = ~x)
cat("davies p :", sprintf("%.6f", dv0$p.value), "\n")
