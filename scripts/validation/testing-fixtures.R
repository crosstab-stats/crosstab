# Synthetic datasets for the manual test checklist (docs/TESTING.md).
#
# WHY THIS FILE EXISTS
# --------------------
# Seven entries in the checklist say "generate X" and hand you an equation, with no
# account of where to type it. Reported by the owner against Compare models: "it starts
# with 'Generate an endogenous regressor' but doesn't say how to do so ... I don't know
# where to put that." So the equations live here instead, as something you can actually
# run, and the checklist points at them.
#
# HOW TO USE IT
# -------------
#   Transform > Run R script... > pick this file.
# It is a FILE PICKER, not a text box. Every frame below then appears in the "Import a
# result as a dataset" dialog that follows; import the one the test asks for. You can
# run the whole file once and import frames from it as you work through the checklist.
#
# TWO THINGS THAT WILL BITE
# -------------------------
#  * A frame named `data` is NEVER offered for import. That name is reserved for the
#    active dataset, which the runner binds for you, and the import list filters it out.
#    Every frame here is named something else on purpose.
#  * Each test wants its OWN dataset. Import the frame, run the test against it, and
#    come back; do not try to run a test against whichever dataset happened to be open.
#
# Seeded, so two people reading the checklist see the same numbers. Changing a seed
# invalidates every figure the checklist quotes against that frame.

set.seed(42)
n <- 500

## --- endog: an endogenous regressor (Compare models, Instrumental variables) -------
## educ is correlated with the error u, so OLS is biased upward; z shifts educ but not
## wage, so it is a valid instrument and TSLS recovers the truth. True coefficients:
## educ 2.0, exper 0.1, constant 5.
z     <- rnorm(n)
u     <- rnorm(n)
exper <- round(runif(n, 0, 30))
educ  <- 8 + 1.1 * z + 1.5 * u
wage  <- 5 + 2 * educ + 0.1 * exper + 3 * u + rnorm(n)
endog <- data.frame(wage = wage, educ = educ, exper = exper, z = z)

## --- polyint: a squared term and an interaction (Linear regression) ----------------
## True: educ 1.2, exper 0.5, exper^2 -0.012, female -6, educ x female 0.8.
educ2  <- rnorm(n, 12, 3)
exper2 <- runif(n, 0, 40)
female <- rbinom(n, 1, 0.5)
polyint <- data.frame(
  educ = educ2, exper = exper2, female = female,
  wage = 5 + 1.2 * educ2 + 0.5 * exper2 - 0.012 * exper2^2 +
         0.8 * educ2 * female - 6 * female + rnorm(n, 0, 2)
)

## --- probitdat: an outcome generated through pnorm (Binary logistic / probit) ------
## Fit it BOTH ways. Probit coefficients should come out ~1.6-1.8x smaller than logit
## on the same data; that ratio is the negative control for the link reaching glm at
## all. True educ coefficient 0.25, intercept -4.
educ3 <- rnorm(400, 12, 3)
probitdat <- data.frame(
  educ = educ3,
  passed = rbinom(400, 1, pnorm(-4 + 0.25 * educ3))
)

## --- counts: equidispersed AND overdispersed, from the same mean -------------------
## An overdispersion test that always (or never) rejects passes either sample alone, so
## both are here. `rnbinom` rather than MASS::rnegbin -- base R, no package to install
## into WebR for a fixture.
x4 <- runif(n, 0, 2)
mu <- exp(0.5 + 0.8 * x4)
counts <- data.frame(
  x = x4,
  y_pois = rpois(n, mu),                        # dispersion ~ 1
  y_nb   = rnbinom(n, size = 0.7, mu = mu)      # dispersion >> 1
)

## --- series: three series for the stationarity tests -------------------------------
## One proves nothing: a test that always says "unit root" passes on `rw` alone.
series <- data.frame(
  t      = 1:n,
  rw     = cumsum(rnorm(n)),                    # a unit root really is there
  wn     = rnorm(n),                            # stationary
  trendy = 0.08 * (1:n) + rnorm(n)              # trends, but no unit root
)

## --- hetero: heteroskedastic and homoskedastic twins (WLS) -------------------------
## `het` has variance in the exact shape FGLS models; `hom` is the control that must
## NOT show a Breusch-Pagan effect. `vproxy` is an explicit weight to test that path.
x5 <- runif(n, 0, 4)
hetero <- data.frame(
  x      = x5,
  het    = 2 + 0.6 * x5 + rnorm(n) * exp(0.25 * x5),
  hom    = 2 + 0.6 * x5 + 3 * rnorm(n),
  vproxy = 1 / exp(0.5 * x5)
)

## --- jointf: two real predictors and two pure noise (Joint hypothesis test) --------
## Both halves are the test: noise1+noise2 jointly must NOT reject, educ+exper must.
educ6  <- rnorm(200, 12, 3)
exper6 <- runif(200, 0, 40)
jointf <- data.frame(
  educ = educ6, exper = exper6,
  noise1 = rnorm(200), noise2 = rnorm(200),
  wage = 5 + 3 * educ6 + 0.1 * exper6 + rnorm(200, 0, 5)
)

cat("Frames ready to import: endog, polyint, probitdat, counts, series, hetero, jointf\n")
