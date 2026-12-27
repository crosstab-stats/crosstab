# Reference values for the new mixed models (#224 count, #225 ordinal/multinomial).
#
# CrossTab WRAPS lme4, ordinal and mclogit, so CLAUDE.md asks for exact agreement.
# Version gaps to keep in view when reading the comparison:
#
#   desktop: lme4 2.1.0, ordinal 2026.7.26, mclogit 0.9.15   (R 4.6.0)
#   WebR:    lme4 2.0-6, ordinal 2026.7.26, mclogit 0.9.15   (R 4.6.0)
#
# Only lme4 differs, by one minor version, and that is the only thing that shows up in
# the numbers. Installing lme4 2.0-6 from the Posit snapshot of 2026-10-15 makes desktop
# and WebR identical to twelve digits, so the platform contributes nothing here. Run:
#   Rscript spike/validate-glmm-R.R
.libPaths(c(Sys.getenv("R_LIBS_USER"), .libPaths()))
suppressMessages(library(lme4))
suppressMessages(library(ordinal))
suppressMessages(library(mclogit))

cat("lme4    ", as.character(packageVersion("lme4")), "\n")
cat("ordinal ", as.character(packageVersion("ordinal")), "\n")
cat("mclogit ", as.character(packageVersion("mclogit")), "\n\n")

# ---------------------------------------------------------------------------
# One fixture, shaped like the thing these were built for: repeated measures on
# the same players across matches. 20 players x 12 matches.
# ---------------------------------------------------------------------------
set.seed(2026)
np <- 20; nm <- 12
d <- expand.grid(player = factor(seq_len(np)), match = seq_len(nm))
d$minutes <- round(runif(nrow(d), 20, 95))
d$home <- rbinom(nrow(d), 1, 0.5)
# A per-player ability, which is what the random intercept is there to capture.
u <- rnorm(np, 0, 0.45)
eta <- -3.1 + 0.35 * d$home + u[as.integer(d$player)] + log(d$minutes)
d$tackles <- rpois(nrow(d), exp(eta))
# An ordered rating and an unordered choice over the same clustering.
lat <- 0.8 * d$home + u[as.integer(d$player)] + rlogis(nrow(d))
d$rating <- cut(lat, breaks = c(-Inf, -0.7, 0.7, Inf), labels = c("poor", "fair", "good"), ordered_result = TRUE)
d$role <- factor(sample(c("hold", "press", "roam"), nrow(d), TRUE, c(.4, .35, .25)))

write.csv(d, "spike/glmm-fixture.csv", row.names = FALSE)
cat("## fixture written: spike/glmm-fixture.csv, rows =", nrow(d), "\n")
cat("tackles mean:", sprintf("%.6f", mean(d$tackles)), " var:", sprintf("%.6f", var(d$tackles)), "\n\n")

# ---------------------------------------------------------------------------
# 1. Poisson GLMM with an exposure offset — the headline case.
# ---------------------------------------------------------------------------
fit <- glmer(tackles ~ home + offset(log(minutes)) + (1 | player), data = d, family = poisson())
co <- summary(fit)$coefficients
cat("## poisson glmm (offset = log minutes)\n")
for (i in seq_len(nrow(co))) {
  cat(sprintf("%-12s est %.6f  se %.6f  z %.6f  p %.6g\n",
              rownames(co)[i], co[i, 1], co[i, 2], co[i, 3], co[i, 4]))
}
vc <- as.data.frame(VarCorr(fit))
cat(sprintf("gvar      %.6f\n", vc$vcov[vc$grp != "Residual"][1]))
rp <- residuals(fit, type = "pearson")
cat(sprintf("dispersion %.6f  (pearson chisq / df, df = %d)\n",
            sum(rp^2) / df.residual(fit), df.residual(fit)))
lam <- exp(mean(predict(fit, type = "link")))
cat(sprintf("icc(log)   %.6f\n", vc$vcov[vc$grp != "Residual"][1] / (vc$vcov[vc$grp != "Residual"][1] + log(1 + 1 / lam))))
cat(sprintf("nobs %d  ngrp %d\n\n", nobs(fit), ngrps(fit)))

# NEGATIVE CONTROL for the dispersion check: the same model on data generated with
# genuine extra-Poisson variation must report a dispersion clearly above 1, where the
# well-specified fit above should sit near it. A checker that never fires is not one.
set.seed(7)
d$over <- rnbinom(nrow(d), mu = exp(eta), size = 0.8)
fo <- glmer(over ~ home + offset(log(minutes)) + (1 | player), data = d, family = poisson())
rpo <- residuals(fo, type = "pearson")
cat("## NEGATIVE CONTROL: overdispersed counts through the same Poisson fit\n")
cat(sprintf("dispersion %.6f  (should be well above the %.1f well-specified value)\n\n",
            sum(rpo^2) / df.residual(fo), sum(rp^2) / df.residual(fit)))

# ---------------------------------------------------------------------------
# 2. Ordinal mixed — clmm
# ---------------------------------------------------------------------------
fit2 <- ordinal::clmm(rating ~ home + (1 | player), data = d)
co2 <- summary(fit2)$coefficients
cat("## ordinal clmm\n")
for (i in seq_len(nrow(co2))) {
  cat(sprintf("%-12s est %.6f  se %.6f  z %.6f  p %.6g\n",
              rownames(co2)[i], co2[i, 1], co2[i, 2], co2[i, 3], co2[i, 4]))
}
cat(sprintf("logLik %.6f\n\n", as.numeric(logLik(fit2))))

# ---------------------------------------------------------------------------
# 3. Multinomial mixed — mblogit
# ---------------------------------------------------------------------------
fit3 <- mclogit::mblogit(role ~ home, random = ~ 1 | player, data = d)
co3 <- summary(fit3)$coefficients
cat("## multinomial mblogit\n")
for (i in seq_len(nrow(co3))) {
  cat(sprintf("%-22s est %.6f  se %.6f\n", rownames(co3)[i], co3[i, 1], co3[i, 2]))
}

# The clmm random-intercept variance. VarCorr returns a LIST of matrices here, not
# lme4's data frame - reading it the lme4 way gives numeric(0), and an if() on a
# zero-length condition errors rather than being FALSE. That took the analysis down.
gv2 <- as.numeric(ordinal::VarCorr(fit2)[[1]])[1]
cat(sprintf("clmm gvar %.7f  (ST^2 %.7f)\n", gv2, as.numeric(fit2$ST[[1]][1, 1])^2))
cat(sprintf("clmm icc  %.7f\n", gv2 / (gv2 + (pi^2) / 3)))
