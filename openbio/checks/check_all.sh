#!/usr/bin/env bash
set -u

CHECK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

overall=0
for check in check_m2.sh check_m3.sh check_m4_defects.sh check_m4_polish.sh check_m5_part_a.sh check_m5_part_b.sh check_wp1_plan_agent.sh check_beta_wp1.sh check_beta_wp2.sh; do
  if "$CHECK_DIR/$check"; then
    :
  else
    overall=1
  fi
done

if [ "$overall" -eq 0 ]; then
  printf 'OVERALL: PASS\n'
else
  printf 'OVERALL: FAIL\n'
fi

exit "$overall"
