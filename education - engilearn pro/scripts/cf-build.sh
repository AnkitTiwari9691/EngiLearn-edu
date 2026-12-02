#!/usr/bin/env bash
set -euo pipefail

# Cloudflare limits each static asset to 25 MiB. Keep the repeated-question
# datasets available while reducing their published size below that limit.
gzip -f frontend/assets/data/repeated-questions.compact.json
gzip -f frontend/assets/data/repeated-questions.csv
