import { describe, expect, it } from "vitest";
import {
  countryOfPerson,
  industrySimilarity,
  isMissing,
  regionOf,
  seniorityFromTitle,
  titleTokens,
  toIso2,
  toSeniorityId,
} from "./normalize.js";

describe("isMissing", () => {
  it("treats placeholder tokens as missing", () => {
    for (const v of ["Unknown", " n/a ", "-", undefined, "", "NULL", "none", "na"]) expect(isMissing(v)).toBe(true);
    expect(isMissing("India")).toBe(false);
  });
});

describe("toIso2", () => {
  it("maps codes, names and aliases to ISO-2", () => {
    expect(toIso2("India")).toBe("IN");
    expect(toIso2("IN")).toBe("IN");
    expect(toIso2("IND")).toBe("IN");
    expect(toIso2("UK")).toBe("GB");
    expect(toIso2("United States of America")).toBe("US");
    expect(toIso2("Narnia")).toBeUndefined();
  });
});

describe("countryOfPerson", () => {
  it("prefers the person's place over the company HQ", () => {
    expect(countryOfPerson({ location: "Bengaluru, Karnataka, India" }, "US")).toBe("IN");
    expect(countryOfPerson({}, "United States")).toBe("US");
    expect(countryOfPerson({ country: "unknown", city: "Pune" })).toBe("IN");
  });
});

describe("toSeniorityId", () => {
  it("maps ids, labels and vendor values", () => {
    expect(toSeniorityId("Executive")).toBe("c_level");
    expect(toSeniorityId("VP")).toBe("vp");
    expect(toSeniorityId("unknown")).toBeUndefined();
    expect(toSeniorityId("Co-founder")).toBe("c_level");
    expect(toSeniorityId("Senior")).toBe("individual_contributor");
    expect(toSeniorityId("manager")).toBe("manager");
  });
});

describe("seniorityFromTitle", () => {
  it("infers ids from titles", () => {
    expect(seniorityFromTitle("Program Lead Managed Service Provider")).toBe("manager");
    expect(seniorityFromTitle("Head of Growth")).toBe("head");
    expect(seniorityFromTitle("Software Engineer")).toBeUndefined();
    expect(seniorityFromTitle("VP of Sales")).toBe("vp");
    expect(seniorityFromTitle("Vice President, Marketing")).toBe("vp");
    expect(seniorityFromTitle("Co-Founder")).toBe("c_level");
  });
});

describe("industrySimilarity", () => {
  it("scores equal, synonym and unrelated industries", () => {
    expect(industrySimilarity("Human Resources", "HR")).toBe(70);
    expect(industrySimilarity("Health & Wellness", "health and wellness")).toBe(100);
    expect(industrySimilarity("Retail", "Software")).toBe(0);
  });
});

describe("titleTokens", () => {
  it("drops stopwords and expands abbreviations", () => {
    expect(titleTokens("VP of Sales")).toEqual(["vice", "president", "sales"]);
    expect(titleTokens("Sr. Mgr, HR & Ops")).toEqual(["senior", "manager", "human", "resources", "ops"]);
  });
});

describe("regionOf", () => {
  it("groups countries into regions", () => {
    expect(regionOf("US")).toBe("NA");
    expect(regionOf("GB")).toBe("UKI");
    expect(regionOf("DE")).toBe("EU");
    expect(regionOf("IN")).toBe("APAC");
    expect(regionOf("AE")).toBe("MEA");
    expect(regionOf("BR")).toBe("LATAM");
  });
});
