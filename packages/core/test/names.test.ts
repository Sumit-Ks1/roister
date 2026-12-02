import { describe, expect, it } from "vitest";
import { cleanCompanyName, cleanFirstName, cleanLastName, fullNameOf, stripLegalSuffixes } from "../src";

describe("cleanFirstName (spec + sample)", () => {
  it.each([
    ["Dr. Jane", "Jane"],
    ["Prof. John", "John"],
    ["Dr. Mary Ann", "Mary"],
    ["Jane Smith", "Jane Smith"],
    ["Mary Beth", "Mary Beth"],
    ["Maria del Mar", "Maria del Mar"],
    ["Marie pier", "Marie pier"],
    ["Benjamin C", "Benjamin C"],
    ["Nicole Crisostomo", "Nicole Crisostomo"],
    ["לימור", "לימור"],
    ["Guillén", "Guillén"],
    ["Dr Jane", "Jane"],
    ["dr. jane", "jane"],
    ["Mr. John Paul", "John"],
    ["Mrs Anne", "Anne"],
    ["Ms. Kim Lee", "Kim"],
    ["Miss Rose", "Rose"],
    ["Sir Elton", "Elton"],
    ["Professor Ada Byron", "Ada"],
    ["Prof Dr. Hans Peter", "Hans"],
    ["Jane 🚀", "Jane"],
    ["🚀 Mary Ann", "Mary"],
    ["Jane ★ Doe", "Jane"],
    ["Mary-Ann", "Mary-Ann"],
    ["O'Neil", "O'Neil"],
    ["Dr.", "Dr"],
    ["Miss", "Miss"],
    ["  Jane  ", "Jane"],
    ["", ""],
  ])("%s -> %s", (input, expected) => expect(cleanFirstName(input)).toBe(expected));
});

describe("cleanLastName / fullName", () => {
  it("removes emoji and symbols only", () => {
    expect(cleanLastName("Smith 🎉")).toBe("Smith");
    expect(cleanLastName("Ochoa Guillén")).toBe("Ochoa Guillén");
    expect(cleanLastName("שלום")).toBe("שלום");
    expect(cleanLastName("O'Brien-Smith")).toBe("O'Brien-Smith");
    expect(fullNameOf("Jane", "Test")).toBe("Jane Test");
    expect(fullNameOf("Jane", "")).toBe("Jane");
  });
});

describe("cleanCompanyName: spec table", () => {
  it.each([
    ["Forceget Supply Chain Logistics - Powered by AI", "Forceget Supply Chain Logistics"],
    ["TFWW, Inc (TForce Worldwide)", "TForce Worldwide"],
    ["Acme Inc", "Acme"],
    ["Northwind LLC", "Northwind"],
    ["Example Ltd.", "Example"],
  ])("%s -> %s", (input, expected) => expect(cleanCompanyName(input)).toBe(expected));
});

describe("cleanCompanyName: sample CSV", () => {
  it.each([
    ["AAA Business Systems, Inc.", "AAA Business Systems"],
    ["Automated Logistics Systems, LLC.", "Automated Logistics Systems"],
    ["IMAGETEC L.P.", "IMAGETEC"],
    ["Hubbard Supply Co.", "Hubbard Supply"],
    ["DWP Global Corp.", "DWP Global"],
    ["Lightserve Corp", "Lightserve"],
    ["Sweet Futures 1, LLC", "Sweet Futures 1"],
    ["Quantum Outsourcing Group®", "Quantum Outsourcing Group"],
    ["Golden Star Technology Inc (GST)", "Golden Star Technology"],
    ["Pharmacy Healthcare Solutions, LLC (PHSL)", "Pharmacy Healthcare Solutions"],
    ["Pride Solutions - Global Consultancy Company", "Pride Solutions"],
    ["Quarry (now Marketbridge)", "Marketbridge"],
    ["Innovative, from Clarivate", "Innovative"],
    ["BTA - Business Technology Architects", "Business Technology Architects"],
    ["ITS - Internet Travel Solutions", "Internet Travel Solutions"],
    ["3545 Consulting-Global", "3545 Consulting-Global"],
    ["AT-NET Services", "AT-NET Services"],
    ["The Marlin Alliance, Inc.", "The Marlin Alliance"],
    ["Innovit USA, Inc", "Innovit USA"],
    ["SA IT Services Inc.", "SA IT Services"],
    ["Columbia/Okura", "Columbia/Okura"],
    ["Fire Fighter Sales & Service Company", "Fire Fighter Sales & Service Company"],
    ["A&R Solutions", "A&R Solutions"],
    ["xiQ, Inc.", "xiQ"],
  ])("%s -> %s", (input, expected) => expect(cleanCompanyName(input)).toBe(expected));
});

describe("cleanCompanyName: suffix variants", () => {
  it.each([
    ["Acme Co., Ltd.", "Acme"],
    ["Acme Co Ltd", "Acme"],
    ["Acme Pte. Ltd.", "Acme"],
    ["Acme Pvt Ltd", "Acme"],
    ["Acme Private Limited", "Acme"],
    ["Acme L.L.C.", "Acme"],
    ["Acme, LLP", "Acme"],
    ["Acme GmbH", "Acme"],
    ["Acme S.A.", "Acme"],
    ["Acme B.V.", "Acme"],
    ["Acme S.p.A.", "Acme"],
    ["Acme Holdings PLC", "Acme Holdings"],
    ["Acme Incorporated", "Acme"],
    ["Acme Corporation", "Acme"],
    ["Acme™ Inc", "Acme"],
    ["Acme | The best widgets", "Acme"],
    ["Acme: Widgets for everyone", "Acme"],
    ["Acme (USA) Inc.", "Acme"],
    ["Inc", "Inc"],
    ["", ""],
  ])("%s -> %s", (input, expected) => expect(cleanCompanyName(input)).toBe(expected));
  it("stripLegalSuffixes is iterative and never empties", () => {
    expect(stripLegalSuffixes("Acme Holdings Inc. LLC")).toBe("Acme Holdings");
    expect(stripLegalSuffixes("LLC")).toBe("LLC");
  });
});
