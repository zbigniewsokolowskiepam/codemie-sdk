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

import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ApiError, NotFoundError } from "../../../src/exceptions";
import { ProjectBudgetError } from "../../../src/models/projectBudget";
import { ProjectBudgetGroupService } from "../../../src/services/projectBudgetGroups";
import { ApiRequestHandler } from "../../../src/utils/http";

jest.mock("../../../src/utils/http", () => ({
  ApiRequestHandler: jest.fn(),
}));
jest.mock("../../../src/auth/credentials");

const GROUPS = "/v1/admin/project-budget-groups";

const category = (budget_id: string, name: string, extra: Record<string, unknown> = {}) => ({
  budget_id,
  category: name,
  max_budget: 10,
  soft_budget: 8,
  budget_duration: "30d",
  member_count: 1,
  allocated_member_budget_total: 5,
  ...extra,
});

const group = (total_amount: number, extra: Record<string, unknown> = {}) => ({
  group_id: "g1",
  project_name: "p",
  name: "g",
  budget_duration: "30d",
  total_amount,
  created_by: "u",
  categories: [category("b1", "platform"), category("b2", "cli")],
  ...extra,
});

/** Await a promise that must reject and hand back the rejection. */
// biome-ignore lint/suspicious/noExplicitAny: callers read arbitrary error fields
async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

describe("ProjectBudgetGroupService.increase", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  let service: ProjectBudgetGroupService;
  // biome-ignore lint/suspicious/noExplicitAny: loose test double of ApiRequestHandler
  let api: any;

  /** Route GET calls: project detail, then the group list. */
  const routeGets = (items: unknown[], detail: unknown = { name: "p", members: [] }) => {
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/projects/")) {
        if (detail instanceof Error) throw detail;
        return detail;
      }
      if (url === GROUPS) return { items, total: items.length };
      if (url === "/v1/projects")
        return { data: [], pagination: { total: 0, page: 0, per_page: 100 } };
      throw new Error(`unexpected GET ${url}`);
    });
  };

  beforeEach(() => {
    api = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
    (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => api);
    service = new ProjectBudgetGroupService(config);
  });

  it("puts one total-only body of the read total plus the amount and returns the new total", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(2500));

    const result = await service.increase("p", 500);

    expect(result.total_amount).toBe(2500);
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 2500 });
    expect(api.put.mock.calls[0][1]).not.toHaveProperty("categories");
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses amount %s as invalid_request before any HTTP call",
    async (amount) => {
      const err = await caught(service.increase("p", amount));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(api.get).not.toHaveBeenCalled();
      expect(api.put).not.toHaveBeenCalled();
    },
  );

  it("rounds the sum to cents", async () => {
    routeGets([group(0.1)]);
    api.put.mockResolvedValue(group(0.3));

    await service.increase("p", 0.2);

    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 0.3 });
  });

  it("returns the total and does not throw when the answer has a FAILED category", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(
      group(2500, {
        categories: [
          category("b1", "platform"),
          category("b2", "cli", { provider_sync_status: "FAILED" }),
        ],
      }),
    );

    const result = await service.increase("p", 500);
    expect(result.total_amount).toBe(2500);
    expect(result.categories[1].provider_sync_status).toBe("FAILED");
  });

  it("throws no_budget and writes nothing when the project has no active group", async () => {
    routeGets([group(2000, { deleted_at: "2026-01-01T00:00:00Z" })]);

    const err = await caught(service.increase("p", 500));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("no_budget");
    expect(api.put).not.toHaveBeenCalled();
  });

  it("throws NotFoundError and writes nothing when the project does not exist", async () => {
    routeGets([], new NotFoundError("Resource", "/v1/projects/p"));

    const err = await caught(service.increase("p", 500));

    expect(err).toBeInstanceOf(NotFoundError);
    expect(api.put).not.toHaveBeenCalled();
  });

  it("maps a 400 of the write to invalid_request with the platform reason", async () => {
    routeGets([group(2000)]);
    api.put.mockRejectedValue(new ApiError("bad", 400, { error: { message: "total too large" } }));

    const err = await caught(service.increase("p", 500));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(err.status).toBe(400);
    expect(err.reason).toBe("total too large");
    expect(err.project).toBe("p");
  });
});

describe("ProjectBudgetGroupService.decrease", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  let service: ProjectBudgetGroupService;
  // biome-ignore lint/suspicious/noExplicitAny: loose test double of ApiRequestHandler
  let api: any;

  /** Route GET calls: project detail, then the group list. */
  const routeGets = (items: unknown[], detail: unknown = { name: "p", members: [] }) => {
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/projects/")) {
        if (detail instanceof Error) throw detail;
        return detail;
      }
      if (url === GROUPS) return { items, total: items.length };
      if (url === "/v1/projects")
        return { data: [], pagination: { total: 0, page: 0, per_page: 100 } };
      throw new Error(`unexpected GET ${url}`);
    });
  };

  beforeEach(() => {
    api = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
    (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => api);
    service = new ProjectBudgetGroupService(config);
  });

  it("puts one total-only body of the read total minus the amount and returns the new total", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(1500));

    const result = await service.decrease("p", 500);

    expect(result.total_amount).toBe(1500);
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 1500 });
    expect(api.put.mock.calls[0][1]).not.toHaveProperty("categories");
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses amount %s as invalid_request before any HTTP call",
    async (amount) => {
      const err = await caught(service.decrease("p", amount));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(api.get).not.toHaveBeenCalled();
      expect(api.put).not.toHaveBeenCalled();
    },
  );

  it.each([1000, 1500])(
    "refuses amount %s on a budget of 1000 after the read, names remove and sends no PUT",
    async (amount) => {
      routeGets([group(1000)]);

      const err = await caught(service.decrease("p", amount));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain("remove");
      expect(api.get).toHaveBeenCalled();
      expect(api.put).not.toHaveBeenCalled();
    },
  );

  it("refuses a decrease whose total rounds to zero, after the read, with no PUT", async () => {
    routeGets([group(1000)]);

    const err = await caught(service.decrease("p", 999.996));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(api.get).toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("rounds the difference to cents", async () => {
    routeGets([group(0.3)]);
    api.put.mockResolvedValue(group(0.1));

    await service.decrease("p", 0.2);

    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 0.1 });
  });

  it("returns the total and does not throw when the answer has a FAILED category", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(
      group(1500, {
        categories: [
          category("b1", "platform"),
          category("b2", "cli", { provider_sync_status: "FAILED" }),
        ],
      }),
    );

    const result = await service.decrease("p", 500);
    expect(result.total_amount).toBe(1500);
    expect(result.categories[1].provider_sync_status).toBe("FAILED");
  });

  it("throws no_budget and writes nothing when the project has no active group", async () => {
    routeGets([group(2000, { deleted_at: "2026-01-01T00:00:00Z" })]);

    const err = await caught(service.decrease("p", 500));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("no_budget");
    expect(api.put).not.toHaveBeenCalled();
  });

  it("throws NotFoundError and writes nothing when the project does not exist", async () => {
    routeGets([], new NotFoundError("Resource", "/v1/projects/p"));

    const err = await caught(service.decrease("p", 500));

    expect(err).toBeInstanceOf(NotFoundError);
    expect(api.put).not.toHaveBeenCalled();
  });

  it("maps a 400 of the write to invalid_request with the platform reason", async () => {
    routeGets([group(2000)]);
    api.put.mockRejectedValue(new ApiError("bad", 400, { error: { message: "total too small" } }));

    const err = await caught(service.decrease("p", 500));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(err.status).toBe(400);
    expect(err.reason).toBe("total too small");
    expect(err.project).toBe("p");
  });
});

describe("ProjectBudgetGroupService.setTotal", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  let service: ProjectBudgetGroupService;
  // biome-ignore lint/suspicious/noExplicitAny: loose test double of ApiRequestHandler
  let api: any;

  const threeCategories = [
    category("b1", "platform"),
    category("b2", "cli"),
    category("b3", "premium_models"),
  ];

  /** Route GET calls: project detail, then the group list. */
  const routeGets = (items: unknown[], detail: unknown = { name: "p", members: [] }) => {
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/projects/")) {
        if (detail instanceof Error) throw detail;
        return detail;
      }
      if (url === GROUPS) return { items, total: items.length };
      if (url === "/v1/projects")
        return { data: [], pagination: { total: 0, page: 0, per_page: 100 } };
      throw new Error(`unexpected GET ${url}`);
    });
  };

  beforeEach(() => {
    api = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
    (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => api);
    service = new ProjectBudgetGroupService(config);
  });

  it("sends one PUT with the full split, zero for unnamed categories, and returns the new total", async () => {
    routeGets([group(1000, { categories: threeCategories })]);
    api.put.mockResolvedValue(group(1500));

    const result = await service.setTotal("p", { total_amount: 1500, categories: { cli: 40 } });

    expect(result.total_amount).toBe(1500);
    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, {
      total_amount: 1500,
      categories: {
        platform: { pct: 60 },
        cli: { pct: 40 },
        premium_models: { pct: 0 },
      },
    });
  });

  it("sends a total-only PUT without categories when none are given", async () => {
    routeGets([group(1000, { categories: threeCategories })]);
    api.put.mockResolvedValue(group(1500));

    await expect(service.setTotal("p", { total_amount: 1500 })).resolves.toMatchObject({
      total_amount: 1500,
    });

    expect(api.put).toHaveBeenCalledTimes(1);
    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 1500 });
    expect(api.put.mock.calls[0][1]).not.toHaveProperty("categories");
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses total %s as invalid_request before any HTTP call",
    async (total) => {
      const err = await caught(service.setTotal("p", { total_amount: total }));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(api.get).not.toHaveBeenCalled();
      expect(api.put).not.toHaveBeenCalled();
    },
  );

  it("reads the project before it refuses an unknown category, and writes nothing", async () => {
    routeGets([group(1000, { categories: threeCategories })]);

    const err = await caught(
      service.setTotal("p", { total_amount: 1500, categories: { bogus: 40 } as never }),
    );

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(api.get).toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("throws no_budget and writes nothing when the project has no active group", async () => {
    routeGets([group(1000, { deleted_at: "2026-01-01T00:00:00Z" })]);

    const err = await caught(service.setTotal("p", { total_amount: 1500 }));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("no_budget");
    expect(api.put).not.toHaveBeenCalled();
  });

  it("throws NotFoundError and writes nothing when the project does not exist", async () => {
    routeGets([], new NotFoundError("Resource", "/v1/projects/p"));

    const err = await caught(service.setTotal("p", { total_amount: 1500 }));

    expect(err).toBeInstanceOf(NotFoundError);
    expect(api.put).not.toHaveBeenCalled();
  });

  it("maps a 409 of the write to invalid_request with the platform reason", async () => {
    routeGets([group(1000, { categories: threeCategories })]);
    api.put.mockRejectedValue(
      new ApiError("conflict", 409, { error: { message: "cli budget is below its usage" } }),
    );

    const err = await caught(
      service.setTotal("p", { total_amount: 1500, categories: { cli: 40 } }),
    );

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(err.status).toBe(409);
    expect(err.reason).toBe("cli budget is below its usage");
    expect(err.project).toBe("p");
  });
});

describe("ProjectBudgetGroupService by-name writes: returned group, cents and unreadable answers", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  let service: ProjectBudgetGroupService;
  // biome-ignore lint/suspicious/noExplicitAny: loose test double of ApiRequestHandler
  let api: any;

  const routeGets = (items: unknown[]) => {
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
      if (url === GROUPS) return { items, total: items.length };
      throw new Error(`unexpected GET ${url}`);
    });
  };

  beforeEach(() => {
    api = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
    (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => api);
    service = new ProjectBudgetGroupService(config);
  });

  it("sends a caller total of more than two decimal places as given", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(1500.005));

    await service.setTotal("p", { total_amount: 1500.005 });

    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 1500.005 });
  });

  it("refuses a setTotal total that rounds to zero cents before any HTTP call", async () => {
    const err = await caught(service.setTotal("p", { total_amount: 0.004 }));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(api.get).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("refuses an increase or decrease amount that rounds to zero cents before any HTTP call", async () => {
    const increaseErr = await caught(service.increase("p", 0.001));
    const decreaseErr = await caught(service.decrease("p", 0.001));

    expect(increaseErr.kind).toBe("invalid_request");
    expect(decreaseErr.kind).toBe("invalid_request");
    expect(api.get).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
  });

  it("refuses a computed total too large to round to cents, before the write", async () => {
    routeGets([group(2000)]);

    const err = await caught(service.increase("p", 1e307));

    expect(err).toBeInstanceOf(ProjectBudgetError);
    expect(err.kind).toBe("invalid_request");
    expect(api.put).not.toHaveBeenCalled();
  });

  it("treats null categories as no split and sends the total only", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(1500));

    await service.setTotal("p", { total_amount: 1500, categories: null as never });

    expect(api.put).toHaveBeenCalledWith(`${GROUPS}/g1`, { total_amount: 1500 });
  });

  it("returns the group of the answer, not the sum computed here, for each write", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(2400));
    expect((await service.increase("p", 500)).total_amount).toBe(2400);

    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(1600));
    expect((await service.decrease("p", 500)).total_amount).toBe(1600);

    routeGets([group(2000)]);
    api.put.mockResolvedValue(group(1400));
    expect((await service.setTotal("p", { total_amount: 1500 })).total_amount).toBe(1400);
  });

  it("returns the group with the per-category provider_sync_status of the answer", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue(
      group(2500, {
        categories: [
          category("b1", "platform"),
          category("b2", "cli", { provider_sync_status: "FAILED" }),
        ],
      }),
    );

    const result = await service.setTotal("p", { total_amount: 2500 });

    expect(result.categories.map((c) => c.provider_sync_status)).toEqual([undefined, "FAILED"]);
  });

  it("surfaces the raw parse error when the answer cannot be read after the send", async () => {
    routeGets([group(2000)]);
    api.put.mockResolvedValue({ bogus: true });

    const err = await caught(service.increase("p", 500));

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ProjectBudgetError);
    expect(api.put).toHaveBeenCalledTimes(1);
  });
});
