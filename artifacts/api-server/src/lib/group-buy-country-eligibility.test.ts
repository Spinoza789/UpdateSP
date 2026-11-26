import { beforeEach, expect, it, vi } from "vitest";
import { getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

const state = vi.hoisted(() => ({
  group: { allowedCountries: ["GB"], excludedCountries: [] } as {
    allowedCountries: string[] | null; excludedCountries: string[];
  } | null,
  country: "GB" as string | null,
  reads: [] as string[],
  parameters: [] as unknown[],
}));
vi.mock("@workspace/db", async () => ({
  ...await import("@workspace/db/schema"),
  db: {
    select() {
      let table = "";
      const query = {
        from(value: any) { table = getTableName(value); state.reads.push(table); return query; },
        where(condition: any) {
          state.parameters.push(...new PgDialect().sqlToQuery(condition).params);
          return query;
        },
        then(resolve: any, reject: any) {
          return Promise.resolve(table === "group_buys" ? state.group ? [state.group] : [] : [{ country: state.country }])
            .then(resolve, reject);
        },
      };
      return query;
    },
  },
}));
import { groupBuyCountryError, groupBuyOrderCountryError } from "./group-buy-country-eligibility";

beforeEach(() => {
  state.group = { allowedCountries: ["GB"], excludedCountries: [] };
  state.country = "GB";
  state.reads = [];
  state.parameters = [];
});
it.each([
  ["GB", "UK"], ["UK", "United Kingdom"], [" United Kingdom ", " gb "], ["united kingdom", "uk"],
])("normalizes an eligible profile %s and delivery %s", (profile, destination) => {
  expect(groupBuyCountryError({ allowedCountries: ["United Kingdom"] }, profile, destination)).toBeNull();
});
it("allows different countries when both are explicitly permitted", () => {
  expect(groupBuyCountryError({ allowedCountries: ["GB", "NL"] }, "Netherlands", "UK")).toBeNull();
});
it.each([null, "", " ", "ZZ", { country: "GB" }])("rejects an unknown delivery country %j", destination => {
  expect(groupBuyCountryError({ allowedCountries: ["GB"] }, "GB", destination)).toContain("delivery country");
});
it("requires a known profile even when the delivery address qualifies", () => {
  expect(groupBuyCountryError({ allowedCountries: ["GB"] }, null, "GB")).toContain("profile country");
});
it("rejects a prohibited member profile even if the destination qualifies", () => {
  expect(groupBuyCountryError({ allowedCountries: ["GB"] }, "NL", "GB")).toContain("profile country");
});
it("normalizes exclusions and gives them priority over allowed entries", () => {
  expect(groupBuyCountryError({ allowedCountries: ["GB"], excludedCountries: ["United Kingdom"] }, "UK", "GB"))
    .toContain("not available");
  expect(groupBuyCountryError({ excludedCountries: ["Poland"] }, "GB", "PL")).toContain("delivery country");
});
it("does not silently turn an invalid allowlist into unrestricted access", () => {
  expect(groupBuyCountryError({ allowedCountries: ["ZZ"] }, "GB", "GB")).not.toBeNull();
});
it("leaves unrestricted ordering unchanged", () => {
  expect(groupBuyCountryError({}, null, null)).toBeNull();
});
it("uses the current profile and the destination actually used by checkout", async () => {
  state.country = "NL";
  expect(await groupBuyOrderCountryError("A94WA", "@Member", "GB", "GB")).toContain("profile country");
  expect(state.parameters).toContain("member");
  expect(state.parameters).toContain("A94WA");
});
it("permits omitted checkout destination when its server-side country fallback is eligible", async () => {
  expect(await groupBuyOrderCountryError("A94WA", "member", undefined, "United Kingdom")).toBeNull();
});
it("does not let an explicit blank destination fall back to an eligible profile", async () => {
  expect(await groupBuyOrderCountryError("A94WA", "member", " ", "GB")).toContain("delivery country");
});
it("re-reads restrictions instead of trusting stale membership or a cached group", async () => {
  state.country = "NL";
  expect(await groupBuyOrderCountryError("A94WA", "member", "NL")).not.toBeNull();
  state.group!.allowedCountries = ["NL"];
  expect(await groupBuyOrderCountryError("A94WA", "member", "NL")).toBeNull();
});
it("does not read member profiles when there are no country restrictions", async () => {
  state.group!.allowedCountries = null;
  expect(await groupBuyOrderCountryError("A94WA", "member", undefined)).toBeNull();
  expect(state.reads).toEqual(["group_buys"]);
});
it("does not query country rules for standalone or wholesale orders without a group", async () => {
  expect(await groupBuyOrderCountryError(null, "member", "Poland")).toBeNull();
  expect(state.reads).toEqual([]);
});
it("does not silently authorize a missing group", async () => {
  state.group = null;
  expect(await groupBuyOrderCountryError("missing", "member", "GB")).not.toBeNull();
});
