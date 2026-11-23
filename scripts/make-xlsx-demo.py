"""Generate the demo spreadsheet used by ?scene=xlsx.

Formulas are written with their computed results (XlsxWriter's fourth argument),
so the read-only viewer can show cached values exactly like Excel would, while
the formula itself stays in the workbook for tooltips and auditing.

Run: <bundled python> scripts/make-xlsx-demo.py
"""
import os

import xlsxwriter

OUT = "public/demo"
os.makedirs(OUT, exist_ok=True)

INK = "#2B2621"
MUTED = "#6D655A"
ACCENT = "#B0632C"
HEADER_BG = "#F2E2CE"
HAIRLINE = "#E5DCCD"

workbook = xlsxwriter.Workbook(os.path.join(OUT, "budget.xlsx"))
workbook.set_properties({"title": "Lume review budget", "author": "Lume demo"})

title_fmt = workbook.add_format({"bold": True, "font_size": 16, "font_color": INK})
subtitle_fmt = workbook.add_format({"italic": True, "font_color": MUTED})
header_fmt = workbook.add_format(
    {
        "bold": True,
        "font_color": ACCENT,
        "bg_color": HEADER_BG,
        "border": 1,
        "border_color": HAIRLINE,
    }
)
text_fmt = workbook.add_format({"font_color": INK, "border": 1, "border_color": HAIRLINE})
number_fmt = workbook.add_format({"num_format": "#,##0", "font_color": INK, "border": 1, "border_color": HAIRLINE})
money_fmt = workbook.add_format({"num_format": '"$"#,##0', "font_color": INK, "border": 1, "border_color": HAIRLINE})
cost_fmt = workbook.add_format({"num_format": '"$"#,##0.00', "font_color": INK, "border": 1, "border_color": HAIRLINE})
total_fmt = workbook.add_format(
    {"bold": True, "font_color": INK, "bg_color": "#FAF6EE", "num_format": "#,##0", "border": 1, "border_color": HAIRLINE}
)
total_money_fmt = workbook.add_format(
    {"bold": True, "font_color": INK, "bg_color": "#FAF6EE", "num_format": '"$"#,##0.00', "border": 1, "border_color": HAIRLINE}
)
notes_title_fmt = workbook.add_format({"bold": True, "font_size": 13, "font_color": INK})
notes_text_fmt = workbook.add_format({"font_color": MUTED})

# ---------------------------------------------------------------- Overview
overview = workbook.add_worksheet("Overview")
overview.set_column("A:A", 16)
overview.set_column("B:B", 18)
overview.set_column("C:C", 12)
overview.set_column("D:D", 18)
overview.set_column("E:E", 16)
overview.set_column("F:F", 14)

overview.write_string(0, 0, "Lume — review budget", title_fmt)
overview.write_string(1, 0, "Read-only spreadsheet preview · generated for the Lume demo", subtitle_fmt)

headers = ["Surface", "Format", "Sessions", "Tokens / session", "Total tokens", "Cost (USD)"]
for column, label in enumerate(headers):
    overview.write_string(3, column, label, header_fmt)

rows = [
    ("Docs", "Markdown", 42, 1860),
    ("Code", "TypeScript", 31, 2400),
    ("Review", "Diff", 18, 3180),
    ("Office", "DOCX/PPTX", 9, 2750),
    ("Media", "MP4", 5, 1200),
]
totals = {"sessions": 0, "tokens": 0, "total": 0, "cost": 0.0}
for index, (surface, fmt, sessions, tokens) in enumerate(rows):
    row = 4 + index
    excel_row = row + 1
    total = sessions * tokens
    cost = total / 1_000_000 * 3.2
    totals["sessions"] += sessions
    totals["tokens"] += tokens
    totals["total"] += total
    totals["cost"] += cost
    overview.write_string(row, 0, surface, text_fmt)
    overview.write_string(row, 1, fmt, text_fmt)
    overview.write_number(row, 2, sessions, number_fmt)
    overview.write_number(row, 3, tokens, number_fmt)
    overview.write_formula(row, 4, "=C%d*D%d" % (excel_row, excel_row), number_fmt, total)
    overview.write_formula(row, 5, "=E%d/1000000*3.2" % excel_row, cost_fmt, cost)

overview.write_string(10, 0, "Total", total_fmt)
overview.write_formula(10, 2, "=SUM(C5:C9)", total_fmt, totals["sessions"])
overview.write_formula(10, 3, "=SUM(D5:D9)", total_fmt, totals["tokens"])
overview.write_formula(10, 4, "=SUM(E5:E9)", total_fmt, totals["total"])
overview.write_formula(10, 5, "=SUM(F5:F9)", total_money_fmt, totals["cost"])

# ---------------------------------------------------------- Budget detail
detail = workbook.add_worksheet("Budget detail")
detail.set_column("A:A", 18)
detail.set_column("B:E", 14)

for column, label in enumerate(["Line item", "Q1", "Q2", "Q3", "Q4"]):
    detail.write_string(0, column, label, header_fmt)

line_items = [
    ("Docs", 1750, 1845, 1940, 2035),
    ("Code", 1930, 2025, 2120, 2215),
    ("Review", 2110, 2205, 2300, 2395),
    ("Office", 2290, 2385, 2480, 2575),
    ("Media", 2470, 2565, 2660, 2755),
    ("Infra", 2650, 2745, 2840, 2935),
    ("Contingency", 2830, 2925, 3020, 3115),
]
for index, (label, *quarters) in enumerate(line_items):
    detail.write_string(1 + index, 0, label, text_fmt)
    for column, value in enumerate(quarters):
        detail.write_number(1 + index, 1 + column, value, money_fmt)

# ------------------------------------------------------------------ Notes
notes = workbook.add_worksheet("Notes")
notes.set_column("A:A", 92)
notes.write_string(0, 0, "Reading notes", notes_title_fmt)
for index, line in enumerate(
    [
        "1. Spreadsheet viewer is read-only; no cell editing, no formulas recalculated.",
        "2. Large sheets are capped with a notice instead of freezing the UI.",
        "3. The workbook is parsed in-memory from the scoped binary read command.",
    ]
):
    notes.write_string(2 + index, 0, line, notes_text_fmt)

workbook.close()
print("xlsx ok", os.path.getsize(os.path.join(OUT, "budget.xlsx")), "bytes")
