import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CompanyResultSchema,
  companySystemPrompt,
  csvSafeCell,
  DomainResultSchema,
  extractJson,
  icpIsUsable,
  icpTitles,
  IcpJsonSchema,
  mergeIcp,
  mockRespond,
  parseIcpText,
  parseResults,
  templateCompanyInstructions,
  templateTitleInstructions,
  TitleResultSchema,
} from "../src";

const text = readFileSync(join(__dirname, "fixtures", "icp-v5.txt"), "utf8");

describe("ICP label parser (sample PDF text)", () => {
  const { icp, found } = parseIcpText(text);
  it("parses organisation fields", () => {
    expect(icp.organization).toBe("Roister");
    expect(icp.seller_domain).toBe("roister.ai");
    expect(icp.seller_offering).toContain("AI-driven Sales Development platform");
    expect(icp.best_fit_segments).toEqual([
      "Market Research & Consulting Firms",
      "SaaS Companies",
      "Cloud Infrastructure & DevOps",
      "E-commerce & Shipping",
      "Franchise-Focused Accounting",
      "Manufacturing And Wholesale",
      "Marketing Agencies",
    ]);
  });
  it("parses the single detailed segment even though its heading comes after the fields", () => {
    expect(icp.segments).toHaveLength(1);
    const s = icp.segments[0]!;
    expect(s.name).toBe("Market Research & Consulting Firms");
    expect(s.description).toBe("Firms offering market insights and consulting services.");
    expect(s.industry).toBe("Professional Services");
    expect(s.niche).toBe("Consulting");
    expect(s.sub_niche).toBe("Market Research & Consulting");
    expect(s.pains).toHaveLength(3);
    expect(s.headcount_ranges).toEqual([
      { min: 51, max: 100 },
      { min: 101, max: 200 },
    ]);
    expect(s.target_locations).toEqual(["North America", "Europe"]);
    expect(s.primary_titles).toEqual(["Chief Marketing Officer", "Director of Sales"]);
    expect(s.secondary_titles).toEqual(["VP of Strategy", "Sales Manager"]);
    expect(s.positive_signals).toEqual(["Goal to cut costs.", "Expanding sales efforts."]);
    expect(s.negative_signals).toEqual(["Growing in-house SDRs.", "Moved to a new platform."]);
    expect(s.disqualifying_signals).toEqual([
      "No budget for tech investments.",
      "Relies solely on inbound marketing.",
    ]);
    expect(found).toContain("HEADCOUNT");
    expect(icpIsUsable(icp)).toBe(true);
  });
  it("ignores footers", () => {
    expect(JSON.stringify(icp)).not.toContain("Powered by");
  });
  it("handles a two-segment document with headings first", () => {
    const two = parseIcpText(
      [
        "ORGANIZATION",
        "Acme",
        "Segment: SaaS",
        "DESCRIPTION",
        "B2B software",
        "HEADCOUNT",
        "51-500",
        "PRIMARY BUYER TITLES",
        "CTO",
        "Segment: Agencies",
        "DESCRIPTION",
        "Marketing agencies",
        "TARGET LOCATION",
        "Europe",
      ].join("\n"),
    ).icp;
    expect(two.segments.map((s) => s.name)).toEqual(["SaaS", "Agencies"]);
    expect(two.segments[0]?.headcount_ranges).toEqual([{ min: 51, max: 500 }]);
    expect(icpTitles(two)).toEqual([{ title: "CTO", tier: "primary" }]);
  });
  it("merge: parser wins for labelled fields, LLM fills gaps", () => {
    const parsed = parseIcpText(text).icp;
    const llm = IcpJsonSchema.parse({
      organization: "Other",
      seller_offering: "x",
      segments: [{ name: "X", industry: "Other", solutions: "filled", value_prop: "" }],
    });
    const merged = mergeIcp(parsed, llm);
    expect(merged.organization).toBe("Roister");
    expect(merged.segments[0]?.industry).toBe("Professional Services");
    expect(merged.segments[0]?.name).toBe("Market Research & Consulting Firms");
    expect(mergeIcp(parsed, null)).toEqual(parsed);
  });
});

describe("prompt templates", () => {
  const icp = parseIcpText(text).icp;
  it("company template contains the required sections", () => {
    const t = templateCompanyInstructions(icp);
    for (const s of [
      "SELLER CONTEXT",
      "TARGET SEGMENT",
      "NOT IN SEGMENT",
      "FIRMOGRAPHIC",
      "SIGNALS",
      "INSUFFICIENT DATA",
      "WORKED EXAMPLES",
    ])
      expect(t).toContain(s);
    expect(t).toContain("51-100, 101-200");
  });
  it("title template lists titles and exclusions", () => {
    const t = templateTitleInstructions(icp);
    expect(t).toContain("Chief Marketing Officer");
    expect(t).toContain("Sales Manager");
    expect(t).toContain("EXCLUSIONS");
    expect(t).toContain("Engineering Manager");
  });
  it("system wrapper appends the fixed contract after editable instructions", () => {
    const p = companySystemPrompt("MY EDITS");
    expect(p.indexOf("MY EDITS")).toBeLessThan(p.indexOf("OUTPUT CONTRACT"));
    expect(p).toContain("UNTRUSTED DATA");
  });
});

describe("LLM output parsing", () => {
  const ok = { id: "a", fit: "fit", confidence: 0.9, segment: "S", reason: "r" };
  it("valid JSON", () => {
    const r = parseResults(JSON.stringify({ results: [ok] }), ["a"], CompanyResultSchema);
    expect(r.missing).toEqual([]);
    expect(r.valid.get("a")?.fit).toBe("fit");
  });
  it("fenced JSON with prose", () => {
    const r = parseResults(
      "Sure!\n```json\n" + JSON.stringify({ results: [ok] }) + "\n```",
      ["a"],
      CompanyResultSchema,
    );
    expect(r.valid.size).toBe(1);
  });
  it("partial / missing ids / invalid items", () => {
    const r = parseResults(
      JSON.stringify({
        results: [ok, { id: "b", fit: "maybe" }, { id: "zzz", fit: "fit", confidence: 1, reason: "" }],
      }),
      ["a", "b", "c"],
      CompanyResultSchema,
    );
    expect([...r.valid.keys()]).toEqual(["a"]);
    expect(r.missing).toEqual(["b", "c"]);
    expect(r.invalid).toBe(1);
  });
  it("tolerates 'No Fit' spelling, numeric ids, bad confidence", () => {
    const r = parseResults(
      JSON.stringify({ results: [{ id: 7, fit: "No Fit", tier: "NONE", confidence: "x", reason: "r" }] }),
      ["7"],
      TitleResultSchema,
    );
    expect(r.valid.get("7")).toMatchObject({ fit: "no_fit", tier: "none", confidence: 0.5 });
  });
  it("garbage -> everything missing", () => {
    expect(parseResults("not json", ["a"], CompanyResultSchema).missing).toEqual(["a"]);
    expect(extractJson('prefix {"a": "}"} suffix')).toEqual({ a: "}" });
  });
  it("domain adjudication schema", () => {
    const r = parseResults(
      '{"results":[{"id":"1","match":"true","reason":"rebrand"}]}',
      ["1"],
      DomainResultSchema,
    );
    expect(r.valid.get("1")?.match).toBe(true);
  });
});

describe("csvSafeCell", () => {
  it.each([
    ["=SUM(A1)", "'=SUM(A1)"],
    ["@cmd", "'@cmd"],
    ["\tx", "'\tx"],
    ["\rx", "'\rx"],
    ["+1 (555) 123-4567", "+1 (555) 123-4567"],
    ["-42", "-42"],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-2+3", "'-2+3"],
    ["Acme", "Acme"],
    ["", ""],
  ])("%j -> %j", (input, expected) => expect(csvSafeCell(input)).toBe(expected));
});

describe("mock LLM", () => {
  const icp = parseIcpText(text).icp;
  it("company fit uses ICP keywords and firmographic facts", () => {
    const out = JSON.parse(
      mockRespond(
        "company_fit",
        [
          {
            id: "1",
            industry: "market research",
            description: "We provide market research and consulting",
            size_check: "in_range",
          },
          { id: "2", industry: "market research", size_check: "out_of_range" },
          { id: "3", industry: "truck transportation", description: "Freight hauling" },
        ],
        icp,
      ),
    );
    expect(out.results.map((r: { fit: string }) => r.fit)).toEqual(["fit", "no_fit", "no_fit"]);
  });
  it("title fit", () => {
    const out = JSON.parse(
      mockRespond(
        "title_fit",
        [
          { id: "1", title: "Regional Sales Manager" },
          { id: "2", title: "Engineering Manager" },
          { id: "3", title: "CMO" },
          { id: "4", title: "CMO Advisor" },
        ],
        icp,
      ),
    );
    expect(out.results.map((r: { fit: string }) => r.fit)).toEqual(["fit", "no_fit", "fit", "no_fit"]);
  });
});
