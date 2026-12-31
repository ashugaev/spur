#!/bin/bash
set -euo pipefail
exec bash "$(dirname "$0")/fetch-comments.sh" --verify "$@"
