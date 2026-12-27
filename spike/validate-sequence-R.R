# Reference values for builtin-sequence (#226 transitions, #227 entropy).
#
# The transition tally and the entropies are HAND-ROLLED in JavaScript — markovchain is
# not in the WebR repo and a cross-tabulation of consecutive pairs is a tally. CLAUDE.md
# then asks for validation against an authority, and for a negative control.
#
# Three authorities are used, in descending order of preference:
#   1. CLOSED FORM, where one exists. A uniform distribution over k states has entropy
#      exactly log2(k); a deterministic chain has conditional entropy exactly 0. These
#      cannot drift and need no package.
#   2. base R - table() for the tally, chisq.test() for the test.
#   3. the `entropy` package, for Shannon on an arbitrary distribution.
#
# Run:  Rscript spike/validate-sequence-R.R
.libPaths(c(Sys.getenv("R_LIBS_USER"), .libPaths()))
has_entropy <- requireNamespace("entropy", quietly = TRUE)
if (!has_entropy) {
  install.packages("entropy", lib = Sys.getenv("R_LIBS_USER"),
                   repos = "https://cloud.r-project.org", quiet = TRUE)
  has_entropy <- requireNamespace("entropy", quietly = TRUE)
}
cat("entropy package available:", has_entropy, "\n\n")

H <- function(counts) {
  p <- counts[counts > 0] / sum(counts)
  -sum(p * log2(p))
}

# ---------------------------------------------------------------------------
# 1. CLOSED FORM — the checks that cannot drift
# ---------------------------------------------------------------------------
cat("## closed form\n")
cat(sprintf("uniform over 4 : H = %.10f  (log2(4) = %.10f)\n", H(c(5, 5, 5, 5)), log2(4)))
cat(sprintf("uniform over 3 : H = %.10f  (log2(3) = %.10f)\n", H(c(7, 7, 7)), log2(3)))
cat(sprintf("single state   : H = %.10f  (must be exactly 0)\n", H(c(9))))
cat(sprintf("50/50          : H = %.10f  (must be exactly 1)\n", H(c(3, 3))))
cat(sprintf("90/10          : H = %.10f\n\n", H(c(90, 10))))

# ---------------------------------------------------------------------------
# 2. The fixture: three chains of match events, with REAL structure in them.
#    Written so the JS side can read exactly the same sequence.
# ---------------------------------------------------------------------------
set.seed(11)
mk <- function(n, start) {
  # A chain that genuinely depends on its previous state, so the chi-square has
  # something to find and the conditional entropy is lower than the marginal.
  P <- matrix(c(0.1, 0.7, 0.2,
                0.3, 0.2, 0.5,
                0.6, 0.2, 0.2), nrow = 3, byrow = TRUE)
  s <- integer(n); s[1] <- start
  for (i in 2:n) s[i] <- sample(1:3, 1, prob = P[s[i - 1], ])
  c("pass", "carry", "shot")[s]
}
ev <- c(mk(60, 1), mk(50, 2), mk(40, 3))
ch <- c(rep("m1", 60), rep("m2", 50), rep("m3", 40))
write.csv(data.frame(chain = ch, event = ev), "spike/sequence-fixture.csv", row.names = FALSE)
cat("## fixture: spike/sequence-fixture.csv, rows =", length(ev), "\n")

# Consecutive pairs WITHIN each chain - the boundary is the whole point.
from <- c(); to <- c()
for (c0 in unique(ch)) {
  e <- ev[ch == c0]
  from <- c(from, head(e, -1)); to <- c(to, tail(e, -1))
}
tb <- table(factor(from, levels = sort(unique(ev))), factor(to, levels = sort(unique(ev))))
cat("pairs:", length(from), " (should be rows - chains =", length(ev) - 3, ")\n")
cat("states:", paste(sort(unique(ev)), collapse = ", "), "\n")
cat("## transition counts (rows = from, alphabetical)\n")
for (i in seq_len(nrow(tb))) cat(" ", rownames(tb)[i], ":", paste(tb[i, ], collapse = " "), "\n")

ct <- suppressWarnings(chisq.test(tb))
cat(sprintf("chisq %.6f  df %d  p %.8f  minExp %.6f\n",
            as.numeric(ct$statistic), as.numeric(ct$parameter),
            as.numeric(ct$p.value), min(ct$expected)))

# Marginal and conditional entropy of the SAME sequence.
cnt <- as.numeric(table(factor(ev, levels = sort(unique(ev)))))
cat(sprintf("H(marginal) %.10f   Hmax %.10f   H/Hmax %.10f\n", H(cnt), log2(3), H(cnt) / log2(3)))
hcond <- sum(rowSums(tb) / sum(tb) * apply(tb, 1, H))
cat(sprintf("H(next|current) %.10f   reduction %.10f\n", hcond, H(cnt) - hcond))

if (has_entropy) {
  cat(sprintf("entropy::entropy agrees: %.10f\n",
              entropy::entropy(cnt, unit = "log2")))
}
cat("\n")

# Stationary distribution, by iteration - the same way the plugin does it.
P <- tb / rowSums(tb)
v <- rep(1 / 3, 3)
for (i in 1:2000) v <- as.numeric(v %*% P)
cat("stationary:", sprintf("%.10f", v), "\n\n")

# ---------------------------------------------------------------------------
# 3. NEGATIVE CONTROLS - the cases where a broken implementation differs
# ---------------------------------------------------------------------------
cat("## NEGATIVE CONTROL: a DETERMINISTIC chain\n")
det <- rep(c("a", "b", "c"), 40)
dfrom <- head(det, -1); dto <- tail(det, -1)
dtb <- table(dfrom, dto)
dh <- sum(rowSums(dtb) / sum(dtb) * apply(dtb, 1, H))
cat(sprintf("H(marginal) %.10f  H(next|current) %.10f  (must be EXACTLY 0)\n",
            H(as.numeric(table(det))), dh))

cat("## NEGATIVE CONTROL: INDEPENDENT draws\n")
set.seed(5)
ind <- sample(c("a", "b", "c"), 3000, TRUE)
itb <- table(head(ind, -1), tail(ind, -1))
ih <- sum(rowSums(itb) / sum(itb) * apply(itb, 1, H))
ihm <- H(as.numeric(table(ind)))
cat(sprintf("H(marginal) %.6f  H(next|current) %.6f  reduction %.6f (must be ~0)\n",
            ihm, ih, ihm - ih))
cat(sprintf("chisq p %.6f  (must NOT be significant)\n",
            suppressWarnings(chisq.test(itb))$p.value))

cat("## NEGATIVE CONTROL: ignoring chain boundaries changes the answer\n")
# Every adjacency, including the two that span matches - what the plugin does when
# no chain variable is given, and the reason it warns.
afrom <- head(ev, -1); ato <- tail(ev, -1)
atb <- table(factor(afrom, levels = sort(unique(ev))), factor(ato, levels = sort(unique(ev))))
cat("pairs with boundaries ignored:", length(afrom), "vs", length(from), "\n")
cat(sprintf("chisq %.6f vs %.6f\n",
            as.numeric(suppressWarnings(chisq.test(atb))$statistic),
            as.numeric(ct$statistic)))
