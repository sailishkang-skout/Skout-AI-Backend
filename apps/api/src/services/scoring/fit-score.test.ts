import { describe, expect, it } from "vitest";
import { scoreFit } from "./fit-score.js";

const P = "p1";

describe("scoreFit", () => {
  it("rows add up to the total", () => {
    const r = scoreFit(
      { prospectId: P, country: "India", title: "Program Lead", industry: "Human Resources" },
      { countries: ["IN"], seniorities: ["manager"], industries: ["Human Resources"] },
    );
    expect(r.factors.geography.score).toBe(100);
    expect(r.factors.seniority.score).toBe(100);
    expect(r.factors.industry.score).toBe(100);
    expect(r.icpScore).toBe(100);
    expect(r.coverage).toBe(1);
  });

  it("harshit regression", () => {
    const r = scoreFit(
      { prospectId: P, title: "Program Lead Managed Service Provider", seniority: "unknown", industry: "Human Resources", country: "India" },
      { countries: ["US", "IN"], seniorities: ["director", "vp"], industries: ["Software"], titles: ["Head of Talent"], minEmployees: 50, maxEmployees: 500 },
    );
    expect(r.factors.geography).toMatchObject({ score: 100, counted: true });
    expect(r.factors.seniority.score).toBe(25);
    expect(r.factors.industry.score).toBe(0);
    expect(r.factors.title.score).toBe(0);
    expect(r.factors.company_size).toMatchObject({ counted: false, explanation: "Company size unknown" });
    expect(r.icpScore).toBe(Math.round((100 * 15 + 25 * 20) / 80));
    expect(r.icpScore).toBe(25);
    expect(r.coverage).toBeCloseTo(0.8);
  });

  it("name-only prospect is low confidence, not low score", () => {
    const r = scoreFit(
      { prospectId: P, fullName: "A B" },
      { countries: ["US", "IN"], seniorities: ["director", "vp"], industries: ["Software"], titles: ["Head of Talent"], minEmployees: 50, maxEmployees: 500 },
    );
    expect(Object.values(r.factors).some((f) => f.counted)).toBe(false);
    expect(r.icpScore).toBe(50);
    expect(r.lowConfidence).toBe(true);
  });

  it("no constrained factors yields 50 and lowConfidence", () => {
    const r = scoreFit({ prospectId: P, title: "CEO", country: "US" }, { productDescription: "x" });
    for (const f of Object.values(r.factors)) expect(f.explanation).toBe("Not in your ICP");
    expect(r.icpScore).toBe(50);
    expect(r.coverage).toBe(0);
    expect(r.lowConfidence).toBe(true);
  });

  it("seniority one step away scores 60", () => {
    const r = scoreFit({ prospectId: P, title: "Director of Sales" }, { seniorities: ["vp"] });
    expect(r.factors.seniority.score).toBe(60);
  });

  it("size near miss", () => {
    const icp = { minEmployees: 50, maxEmployees: 500 };
    expect(scoreFit({ prospectId: P, employeeCount: 600 }, icp).factors.company_size.score).toBe(60);
    expect(scoreFit({ prospectId: P, employeeCount: 740 }, icp).factors.company_size.score).toBe(30);
    expect(scoreFit({ prospectId: P, employeeCount: 2000 }, icp).factors.company_size.score).toBe(0);
  });

  it("parses onboarding employee ranges", () => {
    const icp = { onboarding: { icp: { employeeRanges: ["51-200", "1000+"] } } };
    expect(scoreFit({ prospectId: P, employeeCount: 150 }, icp).factors.company_size.score).toBe(100);
    expect(scoreFit({ prospectId: P, employeeCount: 5000 }, icp).factors.company_size.score).toBe(100);
  });

  it("region partial credit", () => {
    const r = scoreFit({ prospectId: P, country: "France" }, { countries: ["DE"] });
    expect(r.factors.geography.score).toBe(40);
  });

  it("similarity raises but never lowers", () => {
    const icp = { titles: ["Head of Talent"] };
    expect(scoreFit({ prospectId: P, title: "Plumber" }, icp, { title: 80 }).factors.title.score).toBe(80);
    expect(scoreFit({ prospectId: P, title: "Head of Talent" }, icp, { title: 10 }).factors.title.score).toBe(100);
  });

  it("keywords become title targets when titles empty", () => {
    const r = scoreFit({ prospectId: P, title: "Head of RevOps" }, { keywords: ["RevOps"] });
    expect(r.factors.title.score).toBe(100);
  });

  it("person country beats company HQ", () => {
    const r = scoreFit(
      { prospectId: P, location: "Pune, Maharashtra, India", companyHqCountry: "US" },
      { countries: ["US"] },
    );
    expect(r.factors.geography.score).toBe(0);
  });
  it("empty ICP lists fall back to onboarding answers", () => {
    const sen = scoreFit(
      { prospectId: P, title: "Sales Manager" },
      { seniorities: [], onboarding: { people: { seniorities: ["manager"] } } },
    );
    expect(sen.factors.seniority).toMatchObject({ counted: true, score: 100 });
    const geo = scoreFit(
      { prospectId: P, country: "India" },
      { countries: [], onboarding: { icp: { countries: ["IN"] } } },
    );
    expect(geo.factors.geography).toMatchObject({ counted: true, score: 100 });
    const ind = scoreFit(
      { prospectId: P, industry: "Software" },
      { industries: [], onboarding: { icp: { industries: ["Software"] } } },
    );
    expect(ind.factors.industry).toMatchObject({ counted: true, score: 100 });
    const title = scoreFit(
      { prospectId: P, title: "Head of Engineering" },
      { titles: [], onboarding: { people: { departments: ["Engineering"] } } },
    );
    expect(title.factors.title).toMatchObject({ counted: true, score: 100 });
  });

  it("NaN or negative employee counts are unknown", () => {
    for (const n of [Number.NaN, -5]) {
      const r = scoreFit({ prospectId: P, employeeCount: n }, { minEmployees: 50, maxEmployees: 500 });
      expect(r.factors.company_size).toMatchObject({ counted: false, explanation: "Company size unknown" });
    }
  });
});
