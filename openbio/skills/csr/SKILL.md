---
name: csr
description: Make, update or review a clinical study report (CSR) from a protocol, a SAP and study data. OpenDossier checks and prints the report.
---

# Clinical study report

You make the content. OpenDossier checks it and prints it. Never write a script that makes the PDF, never copy or change OpenDossier, and never change the files of the user (protocol, SAP, data).
Use only the files of this study folder. No other study, no older report.

In OpenBio the OpenDossier MCP tools are named `opendossier_inspect_study`, `opendossier_check_csr`, and `opendossier_build_csr` (the skill below calls them `inspect_study`, `check_csr`, and `build_csr`).

## Step 1. Plan
1. Call `inspect_study`. It says `ok: false` while the content does not exist yet; that is normal. Read the protocol and the SAP completely.
2. Elena makes the list from the SAP, from the first line to the last. One row per table, figure, listing or analysis: number, title, data file and columns, analysis set, group variable, statistic or method as the SAP says it, p-value (yes, no, nominal), decimals, SAP section, and whether it also comes as a small table in the text. Add the rules that hold for the whole report, such as the order of testing and missing data.
3. These belong in every CSR when the data exist, also when the SAP does not name them. Mark them "not in the SAP": disposition, baseline, adverse event overview, adverse events by preferred term, serious events by term, events leading to stopping by term, deaths, and a listing of the participants who get a narrative.
4. Bob reads the SAP again himself and checks the list: what is missing, what is too much, what is wrong. Correct the list.
5. Check that the data agree with themselves: the same fact in two columns or files, dates in order, duplicate rows. Plan can only read, so note what you can see; the Agent checks it with a script.
6. Show the user the corrected list, conflicts in the data, and questions. Ask only what the files do not answer and what changes a result, at most 5 questions, each with your proposal. Then the user approves and sends it to the Agent via `Send to Agent →`.

## Step 2. Agent
Agent (build) does this alone and does not call or imitate the specialists. Go through to the end without asking, unless something cannot be done.
1. Save the approved list as `output/sap_list.md`. Check the data with a script and write `output/data_check.md`. Change nothing in the data. A conflict that touches a result comes first in your final answer.
2. Make the numbers (TEMPORARY BRIDGE, until OpenDossier has its own tool `make_tables`): a script in `output/scripts/` calls OpenDossier's statistics, `ctd_core.campaign_v3.stats_v3`, and rounds with `fmt_num` from `ctd_core.renderers.table_lst`. Do not write statistical methods yourself. If `stats_v3` does not have a method that the SAP asks for, stop that analysis and report it. Run with `PYTHONPATH=/home/filmon/Projects/opendossier /home/filmon/Projects/opendossier/.venv/bin/python -B <script>`. The script writes the tables, `results.json`, `narratives.json` and the points of the figures. Never type a result by hand.
3. Write the text of the chapters.
4. Call `check_csr`, correct the content, and then call `build_csr`. An error names the file and the line. Correct the content, never the check. After 5 failed builds, stop and report the errors.
5. Look at the pages: cover, contents, one page with a table, one with a figure, the widest listing.
6. Answer in short: where the PDF is, pages, tables, figures and narratives; conflicts in the data; all remarks of OpenDossier; open points; what you decided yourself. Never say that the report is complete or correct. Tell the user that the review follows in Plan.

## Step 3. Review, in Plan
When the user asks for the review, Elena gives the text (`csr_content/sections/`), the tables and `results.json` to Bob (numbers and statistics against the SAP), Jenny (medical content, and whether anything important in the safety tables is missing in the text) and Nadia (every statement has a source, the sections agree, ICH E3), apart from each other. She makes one list: place, what is wrong, evidence, who found it. The user sends the list to the Agent via `Send to Agent →`, who corrects once and builds again. Then stop, also if points are open.

If OpenDossier refuses the study because it is not simulated, stop and tell the user. Never change `project_type` or the protocol to get past it.

## Rules for the text
- Every result is a placeholder. Typed numbers in chapters 2, 10, 11, 12 and 13 are an error, except numbers that stand literally in the protocol or SAP and are listed in `protocol_numbers_allowlist`.
- Every sentence about the study has a source in the files. No source: leave it out or write "Not provided". Do not write "not collected" or "not performed" unless the files say so.
- For "more frequent" and "less frequent", use only `ae_direction_summary` from `check_csr`. A difference under 2 percentage points is "similar". Name the largest differences for both groups.
- Fatal adverse events and all deaths are two different numbers. No p-values and no "significant" in safety, unless the SAP asks for it.
- Synopsis, 11, 12 and 13 use the same facts. Refer to the full table each time.
- An analysis that is not in the SAP is named once, in 9.8, as "not specified in the SAP".
- No file names, folder paths or notes about the work in the text.

## Files: `<study>/csr_content/`
**`study.yaml`**. Leave out what the files do not give; OpenDossier prints "Not provided".
```yaml
project_type: simulated          # only if the protocol or SAP says so
identity:                        # study_id and title are required
  study_id: ABC-101
  title: A Randomised Study of Drug A
  protocol: ABC-101
  product: Drug A
  disease: Condition X
  header_text: Drug A (ABC-101) — Clinical Study Report   # always fill in
  # also: sponsor, sponsor_address, protocol_version, sap_version, acronym, phase, population,
  # n_subjects, meddra_version, analysis_software, gcp_statement, confidentiality
arms:                            # names exactly as in the data
  active_arm: Drug A
  control_arm: Control           # null for one group
  arm_order: [Drug A, Control]
  arm_short_names: {Drug A: Drug A, Control: Ctrl}
dates: {}                        # report_date, data_cutoff, database_lock, first_subject_screened, last_subject_last_visit
p_value_format: {below: 0.001, decimals: 3}    # as the SAP says
abbreviations:
  - {abbr: AE, definition: Adverse event}
amendments: []                   # {id, date, scope}
protocol_numbers_allowlist:
  - {text: "1.25 mg/kg", source_file: protocol/PROTOCOL.md}   # must stand literally in that file
signatories: []                  # {name, role}
na_sections: {}                  # section number: "Not provided"
```
Other optional `dates`: `report_release`, `signature_date`. Other optional `identity`: `usubjid_pattern`, `ind_number`, `eudract_number`, `nct_number`, `whodrug_version`, `footer_confidential`. `banner_text` defaults to `SIMULATED DATA — TEMPLATE VALIDATION` and must contain `SIMULATED DATA`; `watermark_enabled` may not be false. The protocol or SAP text itself must say the study/data are simulated.

**`results.json`**. One claim per number. `value` is numeric, `source` is non-empty provenance (for example the data file and calculation), `precision` is the number of decimals (integer, optional; default 0 for integers, 1 otherwise), `is_p_value` is optional boolean, `unit` optional text, `audience` optional (`regulatory` default, `market_access`, `both`). Claim IDs are lowercase, start with a letter, and use letters, digits, and underscores.
```json
{
  "claims": {
    "n_total": {"value": 200, "precision": 0, "source": "adsl: randomized subjects"},
    "primary_difference": {"value": 4.2, "precision": 1, "source": "adeff: active minus control"},
    "primary_ci_low": {"value": 2.1, "precision": 1, "source": "adeff: 95% CI low"},
    "primary_ci_high": {"value": 6.3, "precision": 1, "source": "adeff: 95% CI high"},
    "primary_p_value": {"value": 0.0004, "precision": 4, "is_p_value": true, "source": "adeff: primary p-value"}
  },
  "narr": {
    "design": "randomized, double-blind, controlled design",
    "objective": "to evaluate Drug A versus Control"
  }
}
```
`narr` is an optional nested object of text only (no numeric leaves). Use `{{claim:id}}` for a number, `p{{pvalue:id}}` for a p-value (prints `<0.001` below the configured threshold), and `{{narr:path.to.text}}` for text. `study.*` paths come from `study.yaml` (for example `{{narr:study.identity.title}}`, `{{narr:study.arms.active_arm}}`).

**`tables/<table_id>.json`**. One file per table, listing, or appendix table; the filename stem must equal `table_id`. Required: `table_id`, `place` (`in_text`, `appendix`, `listing`), `title`, `population`, `columns`, `rows`. `label` is required for `appendix` and `listing` and is the printed number (for example `"14.1.1"` or `"16.2.1"`). Columns are objects `{ "header": "text", "align": "left|right|decimal", "width": optional int }`; `align` defaults to `left` for the first column and `right` for the rest. Rows are lists of text cells, each row the same length as `columns`; no empty cells, literal `nan`, or `None`. Optional `footnotes` (list of text), `source` (text), `orientation` (`portrait` or `landscape`; default `landscape` for appendix/listing), and `table_role` (`disposition`, `demographics`, `efficacy`, `ae_overview`, `ae_events`, `narrative_listing`, `other`).
```json
{
  "table_id": "t10_disposition",
  "place": "in_text",
  "label": null,
  "title": "Subject Disposition",
  "population": "All Randomized Subjects",
  "columns": [
    {"header": "Category", "align": "left"},
    {"header": "Drug A (N=100)", "align": "right"},
    {"header": "Control (N=100)", "align": "right"}
  ],
  "rows": [
    ["Randomized", "100 (100.0%)", "100 (100.0%)"],
    ["Completed study", "95 (95.0%)", "94 (94.0%)"]
  ],
  "footnotes": [],
  "source": "data/adsl.csv",
  "table_role": "disposition"
}
```
Use `{{table:<table_id>}}` where the table is printed and `{{tableref:<table_id>}}` for an in-text "Table N" reference. `place: "appendix"` tables are numbered in section 14 and `place: "listing"` in section 16. Every CSR needs in-text result tables for disposition and demographics in 10, efficacy in 11, and adverse event overview, adverse events by preferred term, a narrative listing, and deaths in 12. The narrative listing table rows must list the same participants and events as `narratives.json`.

**`figures/<figure_id>.json`**. One file per figure; filename stem must equal `figure_id`. Required: `figure_id`, `kind` (`km`, `bar`, `trajectory`, `forest`, `schema`), `title`, `population`, `source`, and `series` (a non-empty list for all kinds except `schema`, which uses `boxes` and `arrows`, optionally inside `series[0]`). Optional: `footnote`, `x_label`, `y_label`, `y_lim` (two numbers). No layout collisions between labels, axes, and furniture.
- `km` series: `label`, `times`, `survival` (same length); optional `censored_times`, `at_risk_times` and `at_risk_counts` (same length).
- `bar` series: `label`, `categories`, `values` (same length); optional `ci_low`, `ci_high` (same length as `values`).
- `trajectory` series: `label`, `x`, `y` (same length); optional `err` (same length) and `n_at_x` (same length as `x`).
- `forest` series: `label`, `labels`, `estimates`, `ci_low`, `ci_high` (same length); optional `null_value` (number).
- `schema`: `boxes` objects `{ "id" or "label": text, "x", "y", "w", "h" }` (fractions 0–1) and `arrows` objects `{ "from": box id, "to": box id, "label": optional text }`.
```json
{
  "figure_id": "fig_primary_km",
  "kind": "km",
  "title": "Primary Time-to-Event Analysis",
  "population": "Full Analysis Set",
  "source": "ADTTE dataset",
  "x_label": "Study day",
  "y_label": "Proportion without event",
  "y_lim": [0.0, 1.05],
  "series": [
    {"label": "Drug A", "times": [0, 30, 60], "survival": [1.0, 0.92, 0.85],
     "censored_times": [45], "at_risk_times": [0, 30, 60], "at_risk_counts": [100, 92, 85]},
    {"label": "Control", "times": [0, 30, 60], "survival": [1.0, 0.88, 0.79]}
  ]
}
```
Use `{{figure:<figure_id>}}` where the figure is printed.

**`sections/<chapter>.md`**. Required chapter files: `2.md`, `5.md`, `6.md`, `7.md`, `8.md`, `9.md`, `10.md`, `11.md`, `12.md`, `13.md`, `15.md`. Optional: `4.md`, `14.md`, `16.md`. Chapters 1 (title page), 3 (table of contents), cover, and appendices structure are generated by OpenDossier. Use only `##` and `###` headings, following the ICH E3 section numbers and titles that `inspect_study` lists in `e3_sections`. Do not skip required headings; `check_csr` names any missing heading and line. Use placeholders for every result; do not type result numbers in chapters 2, 10, 11, 12, or 13. Chapter 9.8 names analyses not in the SAP once as "not specified in the SAP". Refer to every in-text table and figure with the placeholders at the place where it is printed. For safety direction wording, use only `ae_direction_summary` from `check_csr`; a difference below 2 percentage points is "similar". Do not mention file names, folder paths, or the work itself in the report text.

**`narratives.json`**. Required when a narrative listing table is present (and must list the same participants and events as that table). It is a list of participant records: required `usubjid`, `age` (number or text), `sex`, `group`, `events` (list of text); optional `regimen` (text) and `death` (text or object). OpenDossier writes the narrative paragraphs into section 12.3.2 from these records.
```json
[
  {
    "usubjid": "ABC-001",
    "age": 54,
    "sex": "Female",
    "group": "Drug A",
    "regimen": "Drug A 1.25 mg/kg",
    "events": ["Serious adverse event: Pneumonia (Grade 3)"],
    "death": "Died during follow-up due to disease progression"
  }
]
```

## Output
OpenDossier writes the report under `<study>/output/` (PDF, DOCX, rendered body, tables, figures, and `output/registry/claims_registry_csr.json`). Never edit files under `output/` by hand and never write a PDF script yourself. Run `check_csr` after content edits and `build_csr` only when the checks pass. If `build_csr` reports an error, fix the content file and line it names, then check and build again. After 5 failed builds, stop and report the errors to the user.
