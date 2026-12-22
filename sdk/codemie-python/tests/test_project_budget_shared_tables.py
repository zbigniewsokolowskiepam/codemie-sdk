# Copyright 2026 EPAM Systems, Inc. ("EPAM")
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""The shared project budget case tables are valid, non-empty and uniquely named."""

import json
from pathlib import Path

import pytest

TABLES_DIR = Path(__file__).resolve().parents[2] / "shared-test-cases"


@pytest.mark.parametrize(
    "table",
    [
        "project-budget-split.json",
        "project-budget-amounts.json",
        "project-budget-errors.json",
        "project-budget-update.json",
        "project-budget-writes.json",
    ],
)
def test_shared_table_is_valid_non_empty_and_uniquely_named(table):
    cases = json.loads((TABLES_DIR / table).read_text(encoding="utf-8"))
    assert isinstance(cases, list)
    assert cases
    names = [case["name"] for case in cases]
    assert all(isinstance(name, str) and name for name in names)
    assert len(set(names)) == len(names)
