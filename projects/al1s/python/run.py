"""Collect structured pytest or unittest receipts without persisting captured output."""

import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parent


class PytestReceipt:
    def __init__(self):
        self.selected = []
        self.cases = {}
        self.errors = []

    def pytest_collection_finish(self, session):
        self.selected = [item.nodeid for item in session.items]

    def pytest_collectreport(self, report):
        if report.failed:
            self.errors.append(report.nodeid + ": " + str(report.longrepr).strip().splitlines()[-1])

    def pytest_runtest_logreport(self, report):
        name = report.nodeid
        record = self.cases.setdefault(name, {"status": "incomplete", "durationMs": 0})
        record["durationMs"] += round(report.duration * 1000)
        if report.failed:
            record["status"] = "failed"
            crash = getattr(report.longrepr, "reprcrash", None)
            record["reason"] = str(crash.message if crash else "failure in " + report.when).splitlines()[0]
        elif report.skipped and record["status"] != "failed":
            record["status"] = "skipped"
            record["reason"] = str(report.longrepr[-1]) if isinstance(report.longrepr, tuple) else "skipped"
        elif report.when == "call" and report.passed:
            record["status"] = "passed"


class ImageChecks(unittest.TestResult):
    def __init__(self):
        super().__init__()
        self.cases = {}

    def startTest(self, test):
        super().startTest(test)
        self.started = time.monotonic()
        self.cases[test.id()] = {"status": "passed"}

    def stopTest(self, test):
        self.cases[test.id()]["durationMs"] = round((time.monotonic() - self.started) * 1000)
        super().stopTest(test)


def run_image_checks(files):
    sys.path.insert(0, str(ROOT / "deployment"))
    names = [Path(file).stem for file in files]
    tests = unittest.defaultTestLoader.loadTestsFromNames(names)
    result = ImageChecks()
    tests.run(result)
    errors = []
    for test, message in result.errors + result.failures:
        detail = message.strip().splitlines()[-1]
        if test.id().startswith("unittest.loader._FailedTest"):
            errors.append(detail)
            result.cases.pop(test.id(), None)
        else:
            result.cases[test.id()].update(status="failed", reason=detail)
    for test, reason in result.skipped:
        result.cases[test.id()].update(status="skipped", reason=reason)
    cases = {}
    for name, record in result.cases.items():
        module, cls, method = name.split(".")
        cases[f"deployment/{module}.py::{cls}::{method}"] = record
    return int(not result.wasSuccessful()), list(cases), cases, errors


def main():
    directory, mode, *arguments = sys.argv[1:]
    sys.path.insert(0, str(Path.cwd()))
    if mode == "unittest":
        code, selected, cases, errors = run_image_checks(arguments)
    else:
        import pytest

        receipt = PytestReceipt()
        options = ["-p", "no:cacheprovider", "--tb=short", "--color=no", "-c", str(ROOT / "pytest.ini")]
        with tempfile.TemporaryDirectory(prefix="pytest-") as scratch:
            os.environ["PYTEST_DEBUG_TEMPROOT"] = scratch
            code = int(pytest.main([*options, *arguments], plugins=[receipt]))
        selected, cases, errors = receipt.selected, receipt.cases, receipt.errors
    result = {"selected": selected, "cases": cases, "errors": errors, "exit": code}
    Path(directory, "result.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
