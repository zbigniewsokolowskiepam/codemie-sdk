// Copyright 2026 EPAM Systems, Inc. ("EPAM")
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "@jest/globals";

const TABLES = [
  "project-budget-split.json",
  "project-budget-amounts.json",
  "project-budget-errors.json",
  "project-budget-update.json",
  "project-budget-writes.json",
];

const load = (file: string): unknown[] =>
  JSON.parse(readFileSync(path.resolve(__dirname, "../../../../shared-test-cases", file), "utf-8"));

describe.each(TABLES)("shared case table %s", (file) => {
  it("is valid JSON, not empty, and every case is named", () => {
    const cases = load(file) as { name?: unknown }[];
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      expect(typeof c.name).toBe("string");
    }
  });
});
