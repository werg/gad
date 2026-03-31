#!/bin/bash

setup() {
  echo "Setting up environment..."
  mkdir -p /tmp/test-output
}

run_tests() {
  local test_dir="$1"
  echo "Running tests in $test_dir"
  for f in "$test_dir"/*.test; do
    echo "  Running $f"
  done
}

setup
run_tests "./tests"
echo "Done."
