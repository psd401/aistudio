"""psd-publish-file: an Excel formula must show its result in a preview.

openpyxl saves formulas with no stored result, so a total looked blank in the
Chat and Drive previews. xlsx_values.py stores the result beside the formula.

Skipped when openpyxl is unavailable; requirements-agentcore.txt pins it.
"""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

SCRIPT = (
    Path(__file__).parent / "skills" / "psd-publish-file" / "scripts" / "xlsx_values.py"
)

try:  # pragma: no cover - environment probe
    import openpyxl
    from openpyxl.styles import Font
except ImportError:  # pragma: no cover
    openpyxl = None


@unittest.skipIf(openpyxl is None, "openpyxl is not installed")
class XlsxValuesTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.file = self.folder / "report.xlsx"
        workbook = openpyxl.Workbook()
        first = workbook.active
        first.title = "Q1 & Q2"
        first["A1"] = "Cost"
        first["A1"].font = Font(bold=True)
        first["B2"], first["B3"], first["B4"] = 10, 20.5, 3
        first["B5"] = "=SUM(B2:B4)"
        first["B5"].font = Font(bold=True)
        first["C5"] = '=IF(B5<40,"R&D <ok>","over")'
        first["D5"] = "=B5>1"
        workbook.create_sheet("Total")["A1"] = "='Q1 & Q2'!B5"
        workbook.save(self.file)

    def run_script(self, values):
        path = self.folder / "values.json"
        path.write_text(json.dumps(values), encoding="utf-8")
        done = subprocess.run(
            [sys.executable, str(SCRIPT), "--file", str(self.file), "--values", str(path)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertTrue(done.stdout, done.stderr)
        return done.returncode, json.loads(done.stdout)

    def full_values(self):
        return {
            "Q1 & Q2": {"B5": 33.5, "C5": "R&D <ok>", "D5": True},
            "Total": {"A1": 33.5},
        }

    def test_stores_results_and_keeps_formulas_and_formatting(self):
        self.assertIsNone(
            openpyxl.load_workbook(self.file, data_only=True)["Q1 & Q2"]["B5"].value
        )
        self.assertEqual(self.run_script(self.full_values())[1]["stored"], 4)
        shown = openpyxl.load_workbook(self.file, data_only=True)
        self.assertEqual(shown["Q1 & Q2"]["B5"].value, 33.5)
        self.assertEqual(shown["Q1 & Q2"]["C5"].value, "R&D <ok>")
        self.assertIs(shown["Q1 & Q2"]["D5"].value, True)
        self.assertEqual(shown["Total"]["A1"].value, 33.5)
        formulas = openpyxl.load_workbook(self.file)
        self.assertEqual(formulas["Q1 & Q2"]["B5"].value, "=SUM(B2:B4)")
        self.assertTrue(formulas["Q1 & Q2"]["B5"].font.bold)
        # Excel recalculates on opening, so a wrong stored result doesn't last.
        self.assertTrue(formulas.calculation.fullCalcOnLoad)
        self.assertEqual([p.name for p in self.folder.glob("tmp*")], [])

    def test_running_again_replaces_a_result_and_keeps_the_others(self):
        self.run_script(self.full_values())
        self.assertEqual(self.run_script({"Q1 & Q2": {"B5": "n/a"}})[0], 0)
        shown = openpyxl.load_workbook(self.file, data_only=True)
        self.assertEqual(shown["Q1 & Q2"]["B5"].value, "n/a")
        self.assertEqual(shown["Total"]["A1"].value, 33.5)

    def test_changes_nothing_but_the_formula_cells(self):
        with zipfile.ZipFile(self.file) as book:
            before = {name: book.read(name) for name in book.namelist()}
        self.run_script(self.full_values())
        with zipfile.ZipFile(self.file) as book:
            after = {name: book.read(name) for name in book.namelist()}
        changed = {name for name in before if before[name] != after[name]}
        self.assertEqual(before.keys(), after.keys())
        self.assertEqual(
            changed, {"xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"}
        )

    def test_refuses_a_file_that_is_not_a_workbook(self):
        self.file.write_text("hello", encoding="utf-8")
        self.assertEqual(self.run_script({})[1]["error"], "bad_input")

    def test_names_formulas_that_still_have_no_result(self):
        code, result = self.run_script({"Q1 & Q2": {"B5": 33.5}})
        self.assertEqual((code, result["error"]), (1, "formulas_without_results"))
        self.assertEqual(result["missing"], ["Q1 & Q2!C5", "Q1 & Q2!D5", "Total!A1"])

    def test_bad_input_leaves_the_file_alone(self):
        before = self.file.read_bytes()
        for values in (
            {"Nope": {"B5": 1}},
            {"Q1 & Q2": {"B2": 1}},
            {"Q1 & Q2": {"B5": [1]}},
            {"Q1 & Q2": {"B5": float("nan")}},
            [1],
        ):
            code, result = self.run_script(values)
            self.assertEqual((code, result["error"]), (1, "bad_input"))
            self.assertEqual(self.file.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
