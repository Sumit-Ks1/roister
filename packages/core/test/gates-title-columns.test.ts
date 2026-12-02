import { describe, expect, it } from "vitest";
import {
  canonicalCountry,
  checkLocation,
  checkSize,
  countryFromLocation,
  mapColumns,
  missingRequired,
  normalizeTitle,
  parseHeadcountRanges,
  parseRange,
  parseTargetLocations,
} from "../src";

const ICP = [
  { min: 51, max: 100 },
  { min: 101, max: 200 },
];

describe("parseRange / parseHeadcountRanges", () => {
  it("parses buckets", () => {
    expect(parseRange("201-500")).toEqual({ min: 201, max: 500 });
    expect(parseRange("1,001-5,000")).toEqual({ min: 1001, max: 5000 });
    expect(parseRange("10001+")).toEqual({ min: 10001, max: Infinity });
    expect(parseRange("139")).toEqual({ min: 139, max: 139 });
    expect(parseRange("")).toBeNull();
    expect(parseHeadcountRanges(["51-100, 101-200"])).toEqual(ICP);
    expect(parseHeadcountRanges(["1,001-5,000"])).toEqual([{ min: 1001, max: 5000 }]);
  });
});

describe("checkSize: bucket vs exact-count conflicts", () => {
  it.each([
    ["51-200", "120", "in_range"],
    ["201-500", "139", "in_range"], // bucket out, exact in -> any signal in range
    ["11-50", "46", "out_of_range"], // both outside
    ["11-50", "", "out_of_range"],
    ["", "75", "in_range"],
    ["", "5000", "out_of_range"],
    ["1001-5000", "", "out_of_range"],
    ["11-50", "60", "in_range"],
    ["", "", "unknown"],
  ])("bucket %s count %s -> %s", (bucket, count, expected) => {
    expect(checkSize(bucket, count, ICP).result).toBe(expected);
  });
  it("unknown when the ICP has no range", () => {
    expect(checkSize("11-50", "20", []).result).toBe("unknown");
  });
  it("spec example: software ICP 51-500", () => {
    const r = [{ min: 51, max: 500 }];
    expect(checkSize("", "200", r).result).toBe("in_range");
    expect(checkSize("", "5000", r).result).toBe("out_of_range");
  });
});

describe("region mapping", () => {
  const na_eu = parseTargetLocations(["North America, Europe"]);
  it("maps countries", () => {
    expect(canonicalCountry("United States")).toBe("united states");
    expect(canonicalCountry("USA")).toBe("united states");
    expect(canonicalCountry("U.S.")).toBe("united states");
    expect(canonicalCountry("UK")).toBe("united kingdom");
    expect(canonicalCountry("Atlantis")).toBeNull();
    expect(
      countryFromLocation("2963 Gulf to Bay Blvd, Suite 120, Clearwater, Florida, United States, 33759"),
    ).toBe("united states");
  });
  it.each([
    ["United States", "", "in_target"],
    ["Canada", "", "in_target"],
    ["Mexico", "", "in_target"],
    ["Germany", "", "in_target"],
    ["United Kingdom", "", "in_target"],
    ["Switzerland", "", "in_target"],
    ["Norway", "", "in_target"],
    ["India", "", "out_of_target"],
    ["Israel", "", "out_of_target"],
    ["", "1 Main St, Toronto, Ontario, Canada, M5V", "in_target"],
    ["", "", "unknown"],
    ["Narnia", "", "unknown"],
  ])("%s / %s -> %s", (country, loc, expected) => {
    expect(checkLocation(country, loc, na_eu).result).toBe(expected);
  });
  it("global targets never fail", () => {
    expect(checkLocation("India", "", parseTargetLocations(["Global"])).result).toBe("unknown");
    expect(parseTargetLocations(["Germany"]).global).toBe(false);
    expect(checkLocation("Germany", "", parseTargetLocations(["DACH"])).result).toBe("in_target");
    expect(checkLocation("United States", "", parseTargetLocations(["US & Canada"])).result).toBe(
      "in_target",
    );
  });
});

describe("normalizeTitle", () => {
  it.each([
    ["Director of Sales", "director of sales"],
    ["  Director  of   Sales ", "director of sales"],
    ["Director of Sales & Marketing", "director of sales and marketing"],
    ["Director of Sales, North America", "director of sales"],
    ["Sales Manager - Southeast / South Central", "sales manager"],
    ["Director of Sales (Asia Pacific)", "director of sales"],
    ["Regional Sales Manager - SouthEast", "regional sales manager"],
    ["SALES MANAGER MEXICO", "sales manager mexico"],
    ["Account Executive | Pre-Sales Manager", "account executive | pre-sales manager"],
    ["VP, Sales", "vp, sales"],
    ["Bench sales Manager/Recruitment Manager", "bench sales manager/recruitment manager"],
  ])("%s -> %s", (input, expected) => expect(normalizeTitle(input)).toBe(expected));
});

describe("column mapping", () => {
  it("maps the sample headers and aliases case-insensitively", () => {
    const m = mapColumns([
      "\uFEFFFirst Name",
      "Title",
      "Organization",
      "Email",
      "Company Name",
      "Company Website",
    ]);
    expect(m.email).toBe("Email");
    expect(m.companyName).toBe("Company Name");
    expect(m.organization).toBe("Organization");
    expect(m.firstName).toBe("\uFEFFFirst Name");
    expect(missingRequired(m)).toEqual([]);
  });
  it("aliases", () => {
    const m = mapColumns(["work email", "JOB TITLE", "Company", "Website"]);
    expect(m.email).toBe("work email");
    expect(m.title).toBe("JOB TITLE");
    expect(m.companyName).toBe("Company");
    expect(m.companyWebsite).toBe("Website");
  });
  it("reports missing required", () => {
    expect(missingRequired(mapColumns(["Name", "Title"]))).toEqual(["email", "companyName"]);
  });
});
