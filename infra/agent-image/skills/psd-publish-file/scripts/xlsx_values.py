#!/usr/bin/env python3
"""Store the calculated result beside each formula in an .xlsx file.

openpyxl saves a formula with no result. Excel works it out on opening, but the
Google Chat and Drive previews only show what is stored, so a total looks blank
there. openpyxl has no way to store both, and it also drops the stored results
of a workbook it loads and saves again.

    xlsx_values.py --file report.xlsx --values values.json

values.json maps each sheet to its formula cells and their results:

    {"Budget": {"B5": 1250.5, "C5": "Over", "D5": true}}

The formulas stay. openpyxl marks the workbook to recalculate on opening, so
Excel replaces the stored results with its own.

Prints JSON. Exit 0 when every formula has a result. Exit 1 with `error` when
the input is wrong, or when `missing` lists formulas that still have none (the
results that were given are saved in that case).
"""

import argparse
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
from xml.etree import ElementTree
from xml.sax.saxutils import escape
import zipfile

# A cell with a formula, and its stored result if it has one.
FORMULA_CELL = re.compile(
    r"<c\b([^<>]*)>(<f\b[^<>]*(?:/>|>[^<]*</f>))(?:<v ?/>|<v>([^<]*)</v>)?</c>"
)
CELL_NAME = re.compile(r'\br="([A-Z]+[0-9]+)"')
CELL_TYPE = re.compile(r'\s+t="[^"]*"')
MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
OFFICE = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MAX_LISTED = 20


class InputError(Exception):
    """The caller's file or values can't be used."""


def cell_xml(value):
    """Return the (type attribute, value text) that stores one result."""
    if isinstance(value, bool):
        return ' t="b"', str(int(value))
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise InputError("A result must be a finite number, text, true or false.")
        return "", repr(value)
    if isinstance(value, str):
        return ' t="str"', escape(value)
    raise InputError("A result must be a finite number, text, true or false.")


def fill_sheet(xml, results):
    """Return the sheet XML with results stored, and the cells filled and missing."""
    filled, missing = [], []

    def fill(match):
        attributes, formula, current = match.groups()
        name = CELL_NAME.search(attributes)
        cell = name.group(1) if name else ""
        if cell not in results:
            if not current:
                missing.append(cell)
            return match.group(0)
        kind, text = cell_xml(results[cell])
        filled.append(cell)
        attributes = CELL_TYPE.sub("", attributes)
        return f"<c{attributes}{kind}>{formula}<v>{text}</v></c>"

    return FORMULA_CELL.sub(fill, xml), filled, missing


def sheet_parts(book):
    """Return {part name in the zip: sheet name}."""
    targets = {
        link.get("Id"): link.get("Target", "")
        for link in ElementTree.fromstring(book.read("xl/_rels/workbook.xml.rels"))
    }
    parts = {}
    for sheet in ElementTree.fromstring(book.read("xl/workbook.xml")).iter(
        f"{MAIN}sheet"
    ):
        target = targets.get(sheet.get(f"{OFFICE}id"), "")
        part = target[1:] if target.startswith("/") else f"xl/{target}"
        parts[part] = sheet.get("name")
    return parts


def fill_book(source, target, values):
    """Copy the workbook with results stored. Return (stored count, missing)."""
    parts = sheet_parts(source)
    names = list(parts.values())
    unknown = [name for name in values if name not in names]
    if unknown:
        raise InputError(f"No sheet named {unknown}. The sheets are {names}.")
    stored, missing, unused = 0, [], []
    for item in source.infolist():
        data = source.read(item)
        name = parts.get(item.filename)
        if name is not None:
            results = values.get(name, {})
            xml, done, empty = fill_sheet(data.decode("utf-8"), results)
            data = xml.encode("utf-8")
            stored += len(done)
            missing += [f"{name}!{cell}" for cell in empty]
            unused += [f"{name}!{cell}" for cell in results if cell not in done]
        target.writestr(item, data)
    if unused:
        raise InputError(f"These cells hold no formula: {unused[:MAX_LISTED]}.")
    return stored, missing


def store_results(path, values):
    """Store the results in the workbook at path. Return (stored count, missing).

    Only the formula cells change. Loading and saving with openpyxl here could
    lose parts of the workbook that it doesn't read back.
    """
    if not isinstance(values, dict) or not all(
        isinstance(cells, dict) for cells in values.values()
    ):
        raise InputError('The values must look like {"Sheet name": {"B5": 12}}.')
    with tempfile.TemporaryDirectory(dir=Path(path).resolve().parent) as scratch:
        final = Path(scratch, "final.xlsx")
        try:
            with zipfile.ZipFile(path) as source, zipfile.ZipFile(
                final, "w", zipfile.ZIP_DEFLATED
            ) as target:
                outcome = fill_book(source, target, values)
        except (OSError, KeyError, ValueError, SyntaxError, zipfile.BadZipFile) as error:
            raise InputError(f"Can't read {path} as an .xlsx file: {error}") from error
        os.chmod(final, os.stat(path).st_mode & 0o777)
        os.replace(final, path)
    return outcome


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--file", required=True)
    parser.add_argument("--values", required=True, help="path to a JSON file")
    args = parser.parse_args()
    try:
        try:
            values = json.loads(Path(args.values).read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise InputError(f"Can't read {args.values}: {error}") from error
        stored, missing = store_results(args.file, values)
    except InputError as error:
        print(json.dumps({"error": "bad_input", "message": str(error)}))
        return 1
    if missing:
        print(
            json.dumps(
                {
                    "error": "formulas_without_results",
                    "stored": stored,
                    "missingCount": len(missing),
                    "missing": missing[:MAX_LISTED],
                    "message": "These cells look blank in the Chat and Drive "
                    "previews. Run again with a result for every formula.",
                }
            )
        )
        return 1
    print(json.dumps({"file": args.file, "stored": stored}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
