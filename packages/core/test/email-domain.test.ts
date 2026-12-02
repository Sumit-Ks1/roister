import { describe, expect, it } from "vitest";
import {
  checkPersonalEmail,
  classifyEmail,
  companyDomainFromWebsite,
  companyKeyFor,
  isValidEmail,
  matchEmailDomain,
  normalizeEmail,
  PERSONAL_EMAIL_DOMAINS,
  registrableDomain,
} from "../src";

describe("normalizeEmail", () => {
  it("trims, lowercases and strips wrappers", () => {
    expect(normalizeEmail("  DUPLICATE@ACME.COM  ")).toBe("duplicate@acme.com");
    expect(normalizeEmail("<Jane@Acme.com>")).toBe("jane@acme.com");
    expect(normalizeEmail('"jane@acme.com"')).toBe("jane@acme.com");
    expect(normalizeEmail("mailto:jane@acme.com")).toBe("jane@acme.com");
    expect(normalizeEmail("jane@acme.com\u200B")).toBe("jane@acme.com");
    expect(normalizeEmail(null)).toBe("");
    expect(normalizeEmail("   ")).toBe("");
  });
  it("dedupe key: case and whitespace variants collapse", () => {
    expect(normalizeEmail("  DUPLICATE@ACME.COM  ")).toBe(normalizeEmail("duplicate@acme.com"));
  });
});

describe("isValidEmail", () => {
  it.each([
    "john@acme.com",
    "first.last+tag@sub.acme.co.uk",
    "o'neil@acme.io",
    "a_b-c@x-y.com",
    "yev@terasky.com",
  ])("accepts %s", (e) => expect(isValidEmail(e)).toBe(true));
  it.each([
    "not-an-email",
    "not-an-email-2",
    "a@b",
    "b@b",
    "c@b",
    "@acme.com",
    "john@",
    "john@@acme.com",
    "jo hn@acme.com",
    ".john@acme.com",
    "john.@acme.com",
    "jo..hn@acme.com",
    "john@acme",
    "john@-acme.com",
    "john@acme-.com",
    "john@acme.c",
    "john@acme.c0m",
    "john@acme..com",
    `${"a".repeat(65)}@acme.com`,
    `a@${"b".repeat(250)}.com`,
  ])("rejects %s", (e) => expect(isValidEmail(e)).toBe(false));
});

describe("classifyEmail", () => {
  it("classifies blank / malformed / ok", () => {
    expect(classifyEmail("").status).toBe("blank_email");
    expect(classifyEmail("  ").status).toBe("blank_email");
    expect(classifyEmail("a@b").status).toBe("malformed_email");
    expect(classifyEmail(" Pat@Acme.IO ")).toEqual({ norm: "pat@acme.io", domain: "acme.io", status: "ok" });
  });
});

describe("personal email", () => {
  it("has exactly the 13 providers from the spec", () => {
    expect(PERSONAL_EMAIL_DOMAINS).toEqual([
      "gmail.com",
      "googlemail.com",
      "yahoo.com",
      "ymail.com",
      "hotmail.com",
      "outlook.com",
      "live.com",
      "msn.com",
      "icloud.com",
      "me.com",
      "aol.com",
      "protonmail.com",
      "proton.me",
    ]);
  });
  it("drops providers, keeps exception when company domain is the provider", () => {
    expect(checkPersonalEmail("gmail.com", "acme.com")).toBe("fail");
    expect(checkPersonalEmail("gmail.com", "gmail.com")).toBe("exception_keep");
    expect(checkPersonalEmail("proton.me", "proton.me")).toBe("exception_keep");
    expect(checkPersonalEmail("acme.com", "acme.com")).toBe("pass");
    expect(checkPersonalEmail("yahoo.com", null)).toBe("fail");
  });
});

describe("registrable domains", () => {
  it("normalises website forms", () => {
    expect(companyDomainFromWebsite("http://www.terasky.com")).toBe("terasky.com");
    expect(companyDomainFromWebsite("https://acme.com")).toBe("acme.com");
    expect(companyDomainFromWebsite("go.adapttechnology.com")).toBe("adapttechnology.com");
    expect(companyDomainFromWebsite("innovative.clarivate.com")).toBe("clarivate.com");
    expect(companyDomainFromWebsite("https://acme.co.uk/about")).toBe("acme.co.uk");
    expect(companyDomainFromWebsite("linktr.ee/filtec")).toBeNull();
    expect(companyDomainFromWebsite("https://www.linkedin.com/company/x")).toBeNull();
    expect(companyDomainFromWebsite("")).toBeNull();
    expect(registrableDomain("192.168.0.1")).toBeNull();
  });
  it("company key prefers website, then non-personal email domain, then name", () => {
    expect(companyKeyFor({ companyDomain: "acme.com", emailDomain: "acme.io", companyName: "Acme" })).toBe(
      "acme.com",
    );
    expect(companyKeyFor({ companyDomain: null, emailDomain: "filtec.com", companyName: "FILTEC" })).toBe(
      "filtec.com",
    );
    expect(companyKeyFor({ companyDomain: null, emailDomain: "gmail.com", companyName: "Acme, Inc." })).toBe(
      "name:acme inc",
    );
  });
});

/** Spec table (assignment §7 "Email Domain Matching"): personal check first, then domain match. */
function keep(email: string, companyDomain: string): boolean {
  const domain = email.split("@")[1] ?? "";
  const personal = checkPersonalEmail(domain, companyDomain);
  if (personal === "fail") return false;
  const m = matchEmailDomain({ emailDomain: domain, website: companyDomain, companyName: "" });
  return m.tier === "match" || m.tier === "variant_match";
}

describe("post-fit spec table", () => {
  it.each([
    ["jane@gmail.com", "acme.com", false],
    ["jane@gmail.com", "gmail.com", true],
    ["lee@otherco.com", "acme.com", false],
    ["pat@acme.io", "acme.com", true],
    ["john@acme.com", "acme.com", true],
  ] as const)("%s @ %s -> keep=%s", (email, company, expected) => {
    expect(keep(email, company)).toBe(expected);
  });
});

describe("matchEmailDomain tiers", () => {
  const m = (emailDomain: string, website: string, companyName = "", companyNameForEmails = "") =>
    matchEmailDomain({ emailDomain, website, companyName, companyNameForEmails });

  it("T1 exact", () => {
    expect(m("acme.com", "https://www.acme.com").tier).toBe("match");
    expect(m("terasky.com", "http://www.terasky.com").tier).toBe("match");
  });
  it("T2 TLD variant", () => {
    expect(m("acme.io", "acme.com").tier).toBe("variant_match");
    expect(m("fset.ca", "fset.inc", "FSET").tier).toBe("variant_match");
  });
  it("T3 strong name variants from the sample", () => {
    expect(m("certifiedpower.com", "certifiedpowersolutions.com", "Certified Power Solutions").tier).toBe(
      "variant_match",
    );
    expect(m("insourcess.com", "insource.solutions", "InSource Solutions Group").tier).toBe("variant_match");
    expect(m("adapttechteam.com", "go.adapttechnology.com", "ADAPT Technology").tier).toBe("variant_match");
    expect(m("johnsbrothers.com", "johnsbrotherssecurity.com", "Johns Brothers Security").tier).toBe(
      "variant_match",
    );
    expect(m("gstes.com", "gstinc.com", "Golden Star Technology Inc (GST)").tier).toBe("variant_match");
    expect(m("santoniworldwide.com", "santoniservices.com", "Santoni").tier).toBe("variant_match");
    expect(m("oneaffiniti.com", "extu.com", "OneAffiniti").tier).toBe("variant_match");
    expect(m("filtec.com", "linktr.ee/filtec", "FILTEC").tier).toBe("variant_match");
  });
  it("T4 ambiguous with partial evidence", () => {
    expect(m("unifyes.com", "unifytexas.com", "Unify Energy Solutions").tier).toBe("ambiguous");
    expect(m("novastor.com", "novabackup.com", "NovaBACKUP").tier).toBe("ambiguous");
    expect(m("iii.com", "innovative.clarivate.com", "Innovative, from Clarivate").tier).toBe("ambiguous");
    expect(m("whatever.com", "", "Some Co").tier).toBe("ambiguous");
  });
  it("mismatch without evidence", () => {
    expect(m("otherco.com", "acme.com", "Acme Inc").tier).toBe("mismatch");
    expect(m("subscribeit.com", "allbluesolutions.com", "All Blue Solutions Inc.").tier).toBe("mismatch");
    expect(m("mytnpr.com", "healthnetworkone.com", "Health Network One").tier).toBe("mismatch");
    expect(m("b", "acme.com", "Acme Inc").tier).toBe("mismatch");
  });
});
