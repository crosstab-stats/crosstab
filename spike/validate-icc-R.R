# Reference values for the ICC wrapper in plugins/builtin-agreement (#215).
#
# builtin-agreement WRAPS irr::icc rather than re-implementing it, so the project rule is
# exact equality: same data, same arguments, bit-identical output. This script prints the
# reference numbers; test/agreement-icc.test.mjs holds the same fixture and asserts the
# plugin's R produces them.
#
# SEM and MDC are NOT in irr — they are the two derived quantities the plugin adds, and
# there is no authority package for them, so they are checked against the analytic
# formulae written out here. That is the "analytic values when there is no authority"
# half of the rule.
#
# Run:
#   Rscript spike/validate-icc-R.R
# with `irr` available (install into a user library if the system one is read-only).

suppressWarnings(suppressMessages(library(irr)))

# Six subjects, three raters. Deliberately NOT random: a fixed fixture is the only kind a
# test can assert against, and the spread is wide enough that consistency and absolute
# agreement give visibly different answers (rater C sits about a point high throughout,
# which is exactly the case the two types disagree about).
d <- data.frame(
  A = c(1.0, 2.0, 3.0, 4.0, 2.5, 3.5),
  B = c(1.5, 2.0, 2.5, 4.0, 3.0, 3.0),
  C = c(2.0, 3.0, 3.5, 4.0, 3.5, 4.0)
)

cat("n =", nrow(d), " k =", ncol(d), "\n")
cat("sd(all) =", format(sd(as.numeric(as.matrix(d))), digits = 15), "\n\n")

for (model in c("twoway", "oneway")) {
  for (type in c("agreement", "consistency")) {
    for (unit in c("average", "single")) {
      # irr::icc ignores `type` for the one-way model (there is no rater effect to
      # separate), and says so by naming the result ICC(1) either way. Printed anyway so
      # the test fixture records what it actually returns rather than what we assume.
      fit <- icc(d, model = model, type = type, unit = unit)
      sem <- sd(as.numeric(as.matrix(d))) * sqrt(max(0, 1 - fit$value))
      cat(sprintf("%-9s %-12s %-8s | %-10s value=%.15f lbound=%.15f ubound=%.15f\n",
                  model, type, unit, fit$icc.name, fit$value, fit$lbound, fit$ubound))
      cat(sprintf("                                  F=%.15f df1=%g df2=%g p=%.15f\n",
                  fit$Fvalue, fit$df1, fit$df2, fit$p.value))
      cat(sprintf("                                  SEM=%.15f MDC95=%.15f\n\n",
                  sem, 1.96 * sqrt(2) * sem))
    }
  }
}
