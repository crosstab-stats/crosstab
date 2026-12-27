# A match event feed with a KNOWN rate change, for validating the event-rate analysis.
# Defensive challenges run at 0.35/min for the first 12 minutes, then 1.1/min after —
# the shape the coach described ("accelerated 12-14 min into H1").
set.seed(99)
ev <- list()
rate <- function(from, to, per_min) {
  n <- rpois(1, (to - from) * per_min)
  if (n == 0) return(numeric(0))
  sort(runif(n, from, to))
}
chal <- c(rate(0, 12, 0.35), rate(12, 90, 1.10))
# A second event type with NO change, as the negative control inside the same feed.
pass <- rate(0, 90, 0.9)
cat("challenges:", length(chal), " passes:", length(pass), "\n")
mins <- c(chal, pass)
type <- c(rep("Defensive challenge", length(chal)), rep("Entry final third", length(pass)))
o <- order(mins)
cat('{"minute": [', paste(sprintf("%.3f", mins[o]), collapse=","), '],\n', sep="")
cat('"type": [', paste(sprintf('"%s"', type[o]), collapse=","), ']}\n', sep="")
